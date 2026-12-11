"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, Download, FileText, Folder, PanelRightClose } from "lucide-react";
import { ArtifactPreview, FilePreview } from "./artifacts.jsx";

export const executionCopy = {
  "zh-CN": {
    panel: "文件与产物", files: "文件", artifacts: "产物", close: "收起边栏", back: "返回列表",
    directory: "工作目录", root: "项目根目录", temporary: "本轮使用临时目录", inside: "浏览目录",
    choose: "设为工作目录", browse: "选择工作目录", shared: "共享版本", draft: "当前工作副本",
    diff: "审阅变更", empty: "此目录没有可浏览的文件。", latest: "最近一轮", chat: "会话历史",
    project: "项目历史", workspace: "工作区产物", noArtifacts: "暂无已发布产物。",
    busy: "运行中，等待文件更新。", loading: "正在加载…", failed: "无法访问此文件或目录。",
    fileTooLarge: "文件超过 256 KiB 的预览上限。",
    workDirectoryMissing: "工作目录不存在，或包含不支持的文件链接。", invalidProjectPath: "请选择项目内的相对目录。",
    inputs: "输入产物", select: "选择输入版本", remove: "移除", download: "下载",
    waitingApproval: "等待人工确认", resuming: "正在恢复执行", approvalOutcomeUnknown: "工具结果未知，需要人工核对",
    toolDisabled: "管理员已停用该工具，待执行的操作已停止。", details: "查看运行详情",
    configure: "配置目录与输入", saved: "保存配置", resize: "调整边栏宽度", objective: "任务指令",
  },
  en: {
    panel: "Files and artifacts", files: "Files", artifacts: "Artifacts", close: "Collapse sidebar", back: "Back to list",
    directory: "Working directory", root: "Project root", temporary: "This run uses a temporary directory", inside: "Browsing",
    choose: "Use as working directory", browse: "Choose working directory", shared: "Shared version", draft: "Current worktree",
    diff: "Review changes", empty: "There are no browsable files in this directory.", latest: "Latest run", chat: "Chat history",
    project: "Project history", workspace: "Workspace artifacts", noArtifacts: "No published artifacts yet.",
    busy: "Waiting for the running task to release its files.", loading: "Loading…", failed: "This file or directory is unavailable.",
    fileTooLarge: "The file exceeds the 256 KiB preview limit.",
    workDirectoryMissing: "The working directory is missing or contains unsupported file links.", invalidProjectPath: "Choose a path inside the project.",
    inputs: "Input artifacts", select: "Choose an input version", remove: "Remove", download: "Download",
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
            <FileText size={15} /><span>{entry.name}</span></button>}
        </li>)}
      </ul>
    </>}
  </>;
}

export function InputVersions({ api, locale, project, value, onChange, disabled }) {
  const copy = executionCopy[locale];
  const [open, setOpen] = useState(false);
  const params = new URLSearchParams({ inputs: "1" });
  if (project) params.set("project", project);
  const { data, error } = useResult(api, open ? `/api/workbench/artifacts?${params}` : null);
  return <div className="input-versions">
    {value.map((item) => <button key={item.id} type="button" className="artifact-action" disabled={disabled}
      title={`${copy.remove} · ${item.runTitle ?? ""} · ${item.sha256 ?? item.id}`}
      onClick={() => onChange(value.filter(({ id }) => id !== item.id))}>{item.name ?? item.id} · {(item.sha256 ?? item.id).slice(0, 8)} ×</button>)}
    {!disabled && value.length < 8 && <button type="button" className="artifact-action" aria-expanded={open}
      onClick={() => setOpen(!open)}>{copy.select}</button>}
    {!disabled && open && <select aria-label={copy.inputs} value="" disabled={!data?.length} onChange={(event) => {
      const file = data.find(({ id }) => id === event.target.value);
      if (file) onChange([...value, file]);
      setOpen(false);
    }}>
      <option value="">{error ? copy.failed : data ? (data.length ? copy.select : copy.noArtifacts) : copy.loading}</option>
      {data?.filter(({ id }) => !value.some((item) => item.id === id)).map((item) => (
        <option key={item.id} value={item.id}>{item.name} · {item.runTitle ?? item.runId} · {item.sha256.slice(0, 8)}</option>))}
    </select>}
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
  selection, setSelection, onClose, onChoose, onUse, onReview, markdownComponents }) {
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
      if (event.key !== "Escape") return;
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
    if (!window.matchMedia("(max-width: 900px)").matches) return;
    const previous = document.activeElement;
    panel.current?.querySelector(".drawer-top button")?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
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
          {selection?.file && <ProjectFilePreview key={selection.file.path} project={project.id}
            {...{ api, session, locale, markdownComponents, copy, generation }} file={selection.file} />}
        </> : <p>{copy.temporary}</p>)}
        {shownTab === "artifacts" && (selection?.id ? <ArtifactPreview key={selection.id} id={selection.id}
          api={api} locale={locale} onUse={onUse} markdownComponents={markdownComponents} /> : <>
          <select aria-label={copy.artifacts} value={artifactScope} onChange={(event) => setScope(event.target.value)}>
            {chat && <><option value="latest">{copy.latest}</option><option value="chat">{copy.chat}</option></>}
            <option value="catalog">{project ? copy.project : copy.workspace}</option>
          </select>
          <Published {...{ api, locale, generation }} scope={artifactScope} project={project?.id} runs={chat?.runs ?? []}
            onArtifact={(id) => setSelection({ id })} />
        </>)}
      </div>
    </aside>
  </>;
}
