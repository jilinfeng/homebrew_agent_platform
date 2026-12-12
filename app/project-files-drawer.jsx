"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ArrowLeft, Check, ChevronRight, Download, FileText, Folder, FolderUp, History, Image as ImageIcon, PanelRightClose, Plus, Search, Sparkles, X } from "lucide-react";
import { ArtifactPreview, FilePreview } from "./artifacts.jsx";
import { imageFileName } from "../src/workbench/chat/image-limits.js";
import { translations } from "./i18n.js";
import { ProjectImage } from "./chat-images.jsx";
import WorkbenchPicker from "./workbench-picker.jsx";

export const executionCopy = {
  "zh-CN": {
    panel: "文件与产物", files: "文件", artifacts: "产物", close: "收起边栏", back: "返回列表",
    directory: "工作目录", root: "项目根目录", temporary: "本轮使用临时目录", inside: "浏览目录",
    choose: "设为工作目录", browse: "选择工作目录", shared: "共享版本", draft: "当前工作副本",
    diff: "审阅变更", empty: "此目录没有可浏览的文件。", artifactScope: "产物范围", latest: "最近一轮", chat: "会话历史",
    project: "项目历史", workspace: "工作区产物", noArtifacts: "暂无已发布产物。",
    busy: "运行中，等待文件更新。", loading: "正在加载…", failed: "无法访问此文件或目录。",
    fileTooLarge: "文件超过 256 KiB 的预览上限。",
    workDirectoryMissing: "工作目录不存在，或包含不支持的文件链接。", invalidProjectPath: "请选择项目内的相对目录。",
    inputs: "输入产物", addFile: "添加文件", addArtifact: "添加产物", addExistingArtifact: "添加已有产物", uploadFiles: "上传工作区文件", uploadImages: "上传图片",
    backToAdd: "返回添加菜单", searchArtifacts: "搜索产物文件名", noMatches: "没有匹配的产物。",
    remove: "移除", download: "下载",
    waitingApproval: "等待人工确认", resuming: "正在恢复执行", approvalOutcomeUnknown: "工具结果未知，需要人工核对",
    toolDisabled: "管理员已停用该工具，待执行的操作已停止。", details: "查看运行详情",
    configure: "配置目录与输入", saved: "保存配置", resize: "调整边栏宽度", objective: "任务指令",
  },
  en: {
    panel: "Files and artifacts", files: "Files", artifacts: "Artifacts", close: "Collapse sidebar", back: "Back to list",
    directory: "Working directory", root: "Project root", temporary: "This run uses a temporary directory", inside: "Browsing",
    choose: "Use as working directory", browse: "Choose working directory", shared: "Shared version", draft: "Current worktree",
    diff: "Review changes", empty: "There are no browsable files in this directory.", artifactScope: "Artifact scope", latest: "Latest run", chat: "Chat history",
    project: "Project history", workspace: "Workspace artifacts", noArtifacts: "No published artifacts yet.",
    busy: "Waiting for the running task to release its files.", loading: "Loading…", failed: "This file or directory is unavailable.",
    fileTooLarge: "The file exceeds the 256 KiB preview limit.",
    workDirectoryMissing: "The working directory is missing or contains unsupported file links.", invalidProjectPath: "Choose a path inside the project.",
    inputs: "Input artifacts", addFile: "Add files", addArtifact: "Add artifact", addExistingArtifact: "Add existing artifact", uploadFiles: "Upload workspace file", uploadImages: "Upload images",
    backToAdd: "Back to add menu", searchArtifacts: "Search artifact filenames", noMatches: "No matching artifacts.",
    remove: "Remove", download: "Download",
    waitingApproval: "Waiting for approval", resuming: "Resuming execution", approvalOutcomeUnknown: "Tool result is unknown. Review required.",
    toolDisabled: "An administrator disabled this tool. The pending action was stopped.", details: "Open run details",
    configure: "Configure directory and inputs", saved: "Save configuration", resize: "Resize sidebar", objective: "Task instructions",
  },
};

const projectURL = (id, resource, session, path) => {
  const params = new URLSearchParams({ path });
  if (session) params.set("session", session);
  return `/api/projects/${id}/${resource}?${params}`;
};

function useResult(api, url, generation) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    let retry;
    function load() {
      api(url, { signal: controller.signal }).then((data) => {
        if (!controller.signal.aborted) setResult({ url, data });
      }, (error) => {
        if (controller.signal.aborted) return;
        setResult((prior) => ({ url, error: error.message,
          data: error.message === "busy" && prior?.url === url ? prior.data : null }));
        if (error.message === "busy") retry = setTimeout(load, 1500);
      });
    }
    load();
    return () => { controller.abort(); clearTimeout(retry); };
  }, [api, url, generation]);
  return result?.url === url ? result : {};
}

export function DirectoryTree({ api, project, session, root, generation, copy, onFile, onChoose }) {
  const url = projectURL(project, "directory", session, root);
  const { data, error } = useResult(api, url, generation);
  const [expanded, setExpanded] = useState({});
  return <>
    {error && <p role="status">{error === "busy" ? copy.busy : copy.failed}</p>}
    {!data && !error && <p role="status">{copy.loading}</p>}
    {data && <>
      {onChoose && <button type="button" className="artifact-action" onClick={() => onChoose(root)}>
        {copy.choose} · {root || copy.root}</button>}
      {data.entries.length === 0 && <p>{copy.empty}</p>}
      <ul className="drawer-tree">
        {data.entries.filter(({ directory }) => directory || onFile).map((entry) => <li key={entry.path}>
          {entry.directory ? <>
            <button className="drawer-entry" type="button" aria-expanded={Boolean(expanded[entry.path])}
              onClick={() => setExpanded({ ...expanded, [entry.path]: !expanded[entry.path] })}>
              <ChevronRight size={14} /><Folder size={15} /><span>{entry.name}</span>
            </button>
            {expanded[entry.path] && <DirectoryTree {...{ api, project, session, generation, copy, onFile, onChoose }} root={entry.path} />}
          </> : <button className="drawer-entry" type="button" onClick={() => onFile(entry)}>
            {imageFileName(entry.name) ? <ImageIcon size={15} /> : <FileText size={15} />}<span>{entry.name}</span></button>}
        </li>)}
      </ul>
    </>}
  </>;
}

export function AttachedArtifacts({ locale, value, onChange, disabled }) {
  const copy = executionCopy[locale];
  if (!value.length) return null;
  return <div className="attached-artifacts">
    {value.map((item) => <button key={item.id} type="button" className="artifact-chip" disabled={disabled}
      aria-label={`${copy.remove} ${item.name}`} title={[item.name, item.runTitle, item.createdAt && new Date(item.createdAt).toLocaleString(locale)].filter(Boolean).join(" · ")}
      onClick={() => onChange(value.filter(({ id }) => id !== item.id))}>
      <FileText size={14} aria-hidden="true" /><span>{item.name}</span><X size={13} aria-hidden="true" />
    </button>)}
  </div>;
}

export function AddArtifact({ api, locale, project, value, onChange, disabled, compact, onFiles, onImages, skillPicker, allowArtifacts = true }) {
  const copy = executionCopy[locale];
  const id = useId();
  const trigger = useRef(null);
  const panel = useRef(null);
  const search = useRef(null);
  const upload = useRef(null);
  const [open, setOpen] = useState(false);
  const [section, setSection] = useState("menu");
  const [query, setQuery] = useState("");
  const params = new URLSearchParams({ inputs: "1" });
  if (project) params.set("project", project);
  if (query.trim()) params.set("q", query.trim());
  const label = compact ? copy.addFile : copy.addArtifact;
  const full = value.length >= 8;
  const hasUploadMenu = Boolean(onFiles || onImages);
  const picking = !hasUploadMenu || section === "artifacts";
  const { data, error } = useResult(api, open && picking && !full && allowArtifacts ? `/api/workbench/artifacts?${params}` : null);
  const matches = data?.filter((item) => !value.some(({ id }) => id === item.id));

  function close() {
    panel.current.hidePopover();
  }

  function attach(item) {
    onChange([...value, item]);
    close();
    trigger.current.focus();
  }

  useEffect(() => {
    if (disabled && panel.current?.matches(":popover-open")) panel.current.hidePopover();
  }, [disabled]);

  useEffect(() => {
    if (!open) return;
    if (section === "skills") panel.current.querySelector('[aria-pressed="true"]')?.focus();
    else (picking ? search : upload).current?.focus();
  }, [open, picking, section]);

  return <div className="add-artifact">
    <button ref={trigger} type="button" className={compact ? "icon-button composer-add" : "automation-button add-artifact-button"}
      popoverTarget={id} aria-expanded={open} aria-label={label} title={label} disabled={disabled || (full && !hasUploadMenu)}>
      <Plus size={compact ? 20 : 16} aria-hidden="true" />{!compact && label}
    </button>
    <div ref={panel} id={id} popover="auto" className={`workbench-popover artifact-picker${picking ? "" : " artifact-picker-menu"}`}
      role="group" aria-label={label}
      onToggle={(event) => {
        setOpen(event.newState === "open");
        if (event.newState === "closed") {
          setSection("menu");
          setQuery("");
        }
      }}
      onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
      {section === "skills" && skillPicker ? <>
        <button type="button" className="artifact-picker-item" aria-label={copy.backToAdd} onClick={() => setSection("menu")}>
          <ArrowLeft size={16} /><span>{skillPicker.label}</span>
        </button>
        <div className="artifact-picker-results">
          {skillPicker.options.map(({ value, label }) => <button type="button" key={value} className="artifact-picker-item"
            aria-pressed={value === skillPicker.value} onClick={() => {
              skillPicker.onChange(value);
              close();
              trigger.current.focus();
            }}>
            <span>{label}</span>{value === skillPicker.value && <Check size={15} />}
          </button>)}
        </div>
      </> : !picking ? <>
        {onImages && <button ref={upload} type="button" className="artifact-picker-item" onClick={() => { close(); onImages(); }}>
          <ImageIcon size={17} aria-hidden="true" />
          <span>{copy.uploadImages}<small>{translations[locale].imageLimits}</small></span>
        </button>}
        {onFiles && <button ref={onImages ? undefined : upload} type="button" className="artifact-picker-item"
          onClick={() => { close(); onFiles(); }}>
          <FolderUp size={17} aria-hidden="true" /><span>{copy.uploadFiles}</span>
        </button>}
        {allowArtifacts && <button type="button" className="artifact-picker-item" disabled={full} onClick={() => setSection("artifacts")}>
          <FileText size={17} aria-hidden="true" /><span>{copy.addExistingArtifact}</span><ChevronRight size={15} aria-hidden="true" />
        </button>}
        {skillPicker && <button type="button" className="artifact-picker-item" aria-label={skillPicker.label} onClick={() => setSection("skills")}>
          <Sparkles size={17} /><span>{skillPicker.label}</span><ChevronRight size={15} />
        </button>}
      </> : !full && <>
        <div className="artifact-picker-search">
          {hasUploadMenu ? <button type="button" className="icon-button artifact-picker-back" aria-label={copy.backToAdd}
            title={copy.backToAdd} onClick={() => { setSection("menu"); setQuery(""); }}>
            <ArrowLeft size={16} aria-hidden="true" />
          </button> : <Search size={16} aria-hidden="true" />}
          <input ref={search} type="search" maxLength={120} aria-label={copy.searchArtifacts} placeholder={copy.searchArtifacts}
            value={query} onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                if (matches?.length === 1) attach(matches[0]);
              }
            }} />
        </div>
        <div className="artifact-picker-results">
          {matches?.length ? matches.map((item) => <button key={item.id} type="button" className="artifact-picker-item" onClick={() => attach(item)}>
            <FileText size={17} aria-hidden="true" />
            <span><strong>{item.name}</strong><small>{[item.runTitle, new Date(item.createdAt).toLocaleString(locale)].filter(Boolean).join(" · ")}</small></span>
          </button>) : <p role="status">{error ? copy.failed : !data ? copy.loading : query.trim() || data.length ? copy.noMatches : copy.noArtifacts}</p>}
        </div>
      </>}
    </div>
  </div>;
}

function ProjectFilePreview({ api, project, session, file, locale, markdownComponents, copy, generation }) {
  const url = projectURL(project, "preview", session, file.path);
  const { data, error } = useResult(api, url, generation);
  return <>
    <div className="drawer-file-heading"><strong>{file.name}</strong><small>{file.path}</small></div>
    {error === "busy" && <p role="status">{copy.busy}</p>}
    <div className="artifact-preview-body">
      {error === "fileTooLarge" ? <p role="status">{copy.fileTooLarge}</p> :
        <FilePreview detail={{ name: file.name, format: data?.format }} preview={data} failed={error && error !== "busy"}
        locale={locale} markdownComponents={markdownComponents}
        html={`${projectURL(project, "html", session, file.path)}&v=${data?.revision ?? ""}`} />}
    </div>
    {data && <a className="artifact-action" href={projectURL(project, "download", session, file.path)} download>
      <Download size={15} />{copy.download}</a>}
  </>;
}

function Published({ runs, api, project, locale, scope, generation, onArtifact }) {
  const copy = executionCopy[locale];
  const url = scope === "catalog" ? `/api/workbench/artifacts${project ? `?project=${project}` : ""}` : null;
  const { data, error } = useResult(api, url, generation);
  if (url && !data) return <p role="status">{error ? copy.failed : copy.loading}</p>;
  const groups = new Map();
  const files = url ? data : (scope === "latest" ? runs.slice(-1) : [...runs].reverse()).flatMap((run) =>
    (run.artifacts ?? []).map((file) => ({ ...file, runId: run.id, runTitle: run.prompt })));
  for (const file of files) {
    if (!groups.has(file.runId)) groups.set(file.runId, []);
    groups.get(file.runId).push(file);
  }
  if (!groups.size) return <p>{copy.noArtifacts}</p>;
  return [...groups].map(([id, versions]) => <section className="drawer-version-group" key={id}>
    <small title={id}>{versions[0].runTitle?.slice(0, 90) || id}</small>
    {versions.map((file) => <button className="drawer-entry" type="button" key={file.id} onClick={() => onArtifact(file.id)}>
      <FileText size={16} /><span>{file.name}<small>{[file.sourcePath, file.sha256?.slice(0, 8),
        file.createdAt && new Date(file.createdAt).toLocaleString(locale)].filter(Boolean).join(" · ")}</small></span>
    </button>)}
  </section>);
}

export function ProjectFilesDrawer({ api, locale, project, chat, runPath, choosing, busy, generation,
  selection, setSelection, onClose, onChoose, onUse, onUseImage, onReview, markdownComponents }) {
  const copy = executionCopy[locale];
  const [tab, setTab] = useState("files");
  const panel = useRef(null);
  const [scope, setScope] = useState(null);
  const [shared, setShared] = useState(false);
  const [width, setWidth] = useState(() => {
    try { return Math.max(300, Math.min(750, Number(localStorage.getItem("workbench:right-drawer")) || 440)); }
    catch { return 440; }
  });
  const shownTab = selection?.id ? "artifacts" : choosing || selection?.file ? "files" : tab;
  const artifactScope = scope ?? (chat ? "latest" : "catalog");
  const session = project?.git && !shared ? chat?.id : undefined;
  const root = choosing ? "" : runPath;
  const canChoose = project && !busy && onChoose && (choosing || (!shared && !selection));
  function resize(value) {
    const size = Math.max(300, Math.min(750, value));
    setWidth(size);
    try { localStorage.setItem("workbench:right-drawer", String(size)); } catch {}
  }
  useEffect(() => {
    const escape = (event) => {
      if (event.key !== "Escape" || document.querySelector("dialog[open]")) return;
      if (selection) {
        setTab(shownTab);
        setSelection(null);
      } else {
        onClose();
      }
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [selection, setSelection, onClose, shownTab]);
  useEffect(() => {
    const previous = document.activeElement;
    panel.current?.querySelector(".drawer-top button")?.focus({ preventScroll: true });
    return () => { if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  return <>
    <button type="button" className="drawer-backdrop" tabIndex={-1} aria-hidden="true" onClick={onClose} />
    <aside ref={panel} className="files-drawer" style={{ "--drawer-width": `${width}px` }} aria-label={copy.panel}>
      <div className="drawer-resize" role="separator" aria-label={copy.resize} aria-orientation="vertical" tabIndex={0}
        aria-valuemin={300} aria-valuemax={750} aria-valuenow={width}
        onKeyDown={(event) => {
          if (["ArrowLeft", "ArrowRight"].includes(event.key)) {
            event.preventDefault();
            resize(width + (event.key === "ArrowLeft" ? 20 : -20));
          }
        }}
        onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
        onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) resize(window.innerWidth - event.clientX); }} />
      <header className="drawer-top"><strong>{copy.panel}</strong>
        <button type="button" className="icon-button" title={copy.close} aria-label={copy.close} onClick={onClose}>
          <PanelRightClose size={18} /></button></header>
      <nav className="drawer-tabs">
        {["files", "artifacts"].map((item) => <button type="button" key={item} className="automation-button"
          aria-pressed={shownTab === item} onClick={() => { setSelection(null); setTab(item); }}>{copy[item]}</button>)}
      </nav>
      <div className="drawer-content">
        {selection && <button className="artifact-action" type="button" onClick={() => {
          setTab(shownTab);
          setSelection(null);
        }}><ArrowLeft size={15} />{copy.back}</button>}
        {shownTab === "files" && (project ? <>
          <div className="drawer-file-heading"><strong>{project.name}</strong>
            <small>{copy.directory} · {runPath || copy.root}</small>
            {choosing && <small>{copy.inside} · {copy.root}</small>}
          </div>
          {project.git && chat && <div className="artifact-actions">
            <button type="button" className="artifact-action" onClick={() => { setShared(!shared); setSelection(null); }}>{shared ? copy.draft : copy.shared}</button>
            <button type="button" className="artifact-action" onClick={onReview}>{copy.diff}</button>
          </div>}
          <div hidden={Boolean(selection?.file)} key={`${project.id}/${session ?? ""}/${root}`}>
            <DirectoryTree api={api} project={project.id} session={session} root={root} generation={generation}
              copy={copy} onFile={(file) => setSelection({ file })} onChoose={canChoose ? onChoose : null} />
          </div>
          {selection?.file && (imageFileName(selection.file.name) ? <>
            <div className="drawer-file-heading"><strong>{selection.file.name}</strong><small>{selection.file.path}</small></div>
            <ProjectImage key={[project.id, session, selection.file.path, generation].join("/")}
              name={selection.file.name} url={projectURL(project.id, "download", session, selection.file.path)}
              copy={translations[locale]} onUse={onUseImage} disabled={busy} />
          </> : <ProjectFilePreview key={selection.file.path} project={project.id}
            {...{ api, session, locale, markdownComponents, copy, generation }} file={selection.file} />)}
        </> : <p>{copy.temporary}</p>)}
        {shownTab === "artifacts" && (selection?.id ? <ArtifactPreview key={selection.id} id={selection.id}
          api={api} locale={locale} onUse={onUse} markdownComponents={markdownComponents} /> : <>
          <WorkbenchPicker label={copy.artifactScope} value={artifactScope} onChange={setScope}
            icon={<History size={15} aria-hidden="true" />} options={[
              ...(chat ? [{ value: "latest", label: copy.latest }, { value: "chat", label: copy.chat }] : []),
              { value: "catalog", label: project ? copy.project : copy.workspace },
            ]} />
          <Published {...{ api, locale, generation }} scope={artifactScope} project={project?.id} runs={chat?.runs ?? []}
            onArtifact={(id) => setSelection({ id })} />
        </>)}
      </div>
    </aside>
  </>;
}
