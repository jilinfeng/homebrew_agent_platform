"use client";

import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft, ArrowUpRight, ChevronRight, FileText, Folder, FolderOpen, GitBranch, MessageCircle, Package, Plus, Search, X,
} from "lucide-react";
import { ArtifactCards } from "./artifacts.jsx";
import WorkbenchPicker from "./workbench-picker.jsx";

export const projectCopy = {
  "zh-CN": {
    title: "项目", name: "项目名称", ordinary: "共享目录", git: "Git 项目", create: "创建项目",
    directoryInfo: "会话直接共享同一份文件。", gitInfo: "每个会话拥有独立的工作副本，可审阅后合入。",
    search: "搜索项目", choose: "选择会话项目", noProject: "不归入项目", allProjects: "返回项目列表",
    noProjects: "还没有项目。", noMatches: "没有找到匹配的项目。", kind: "项目类型",
    newChat: "新建项目会话", files: "文件", shared: "共享文件", fileVersion: "文件版本", draft: "会话工作副本",
    chats: "会话", artifacts: "产物", emptyChats: "这个项目还没有会话。", emptyArtifacts: "这个项目还没有已发布的产物。",
    emptyFiles: "这个版本还没有文件。", pickFile: "选择文件以查看内容。", save: "保存文件", saved: "文件已保存",
    diff: "审阅变更", confirm: "确认合入", close: "关闭", cancel: "取消", retry: "重试",
    sync: "同步共享版本", conflicts: "冲突文件", changed: "草稿或共享版本已变化，请重新审阅。",
    busy: "会话正在运行，结束后可打开工作副本。", failed: "项目操作失败，请重试。",
    invalidProject: "请输入有效的项目名称。", loading: "正在加载…", merged: "已合入共享分支", current: "没有待合入的变更。",
  },
  en: {
    title: "Projects", name: "Project name", ordinary: "Shared directory", git: "Git project", create: "Create project",
    directoryInfo: "Chats work directly in the same files.", gitInfo: "Each chat has a worktree for changes you can review and merge.",
    search: "Search projects", choose: "Choose a project for this chat", noProject: "No project", allProjects: "Back to projects",
    noProjects: "No projects yet.", noMatches: "No matching projects.", kind: "Project type",
    newChat: "New project chat", files: "Files", shared: "Shared files", fileVersion: "File version", draft: "Chat worktree",
    chats: "Chats", artifacts: "Artifacts", emptyChats: "This project has no chats yet.", emptyArtifacts: "This project has no published artifacts yet.",
    emptyFiles: "This version has no files.", pickFile: "Select a file to view its contents.", save: "Save file", saved: "File saved",
    diff: "Review changes", confirm: "Confirm merge", close: "Close", cancel: "Cancel", retry: "Retry",
    sync: "Sync shared version", conflicts: "Conflicting files", changed: "The draft or shared version changed. Review it again.",
    busy: "Wait for the chat run to finish before opening its worktree.", failed: "Project action failed. Try again.",
    invalidProject: "Enter a valid project name.", loading: "Loading…", merged: "Merged into the shared branch", current: "No changes to merge.",
  },
};

export function useProjectDirectory(api, workspaceId) {
  const [result, setResult] = useState(null);
  const [revision, setRevision] = useState(0);
  const current = result?.workspaceId === workspaceId ? result : null;

  useEffect(() => {
    if (!workspaceId) return;
    const controller = new AbortController();
    api("/api/projects", { signal: controller.signal })
      .then((items) => {
        if (!controller.signal.aborted) setResult({ workspaceId, items, revision });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setResult((previous) => ({
          workspaceId, revision, error: true, items: previous?.workspaceId === workspaceId ? previous.items : [],
        }));
      });
    return () => controller.abort();
  }, [api, revision, workspaceId]);

  function add(project) {
    setResult((previous) => ({
      workspaceId, revision, items: [...(previous?.workspaceId === workspaceId ? previous.items : []), project],
    }));
    setRevision((value) => value + 1);
  }

  return {
    items: current?.items ?? [],
    loading: current?.revision !== revision,
    error: Boolean(current?.error && current.revision === revision),
    retry: () => setRevision((value) => value + 1),
    add,
  };
}

function projectError(error) {
  const notices = { busy: "busy", invalidProject: "invalidProject", projectReviewChanged: "changed" };
  return notices[error.message] ?? "failed";
}

function ProjectCreateDialog({ api, copy, onClose, onCreate }) {
  const dialog = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);

  async function create(event) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = String(data.get("name")).trim();
    if (!name) {
      setError("invalidProject");
      return;
    }
    setBusy(true);
    setError("");
    try {
      onCreate(await api("/api/projects", { data: { name, git: data.get("kind") === "git" } }));
    } catch (error) {
      setError(projectError(error));
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="search-dialog project-dialog" aria-labelledby="project-create-title"
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
    <header className="project-dialog-header">
      <span className="project-mark"><FolderOpen size={20} /></span>
      <h2 id="project-create-title">{copy.create}</h2>
      <button type="button" className="icon-button" aria-label={copy.close} disabled={busy} onClick={onClose}><X size={19} /></button>
    </header>
    <form className="project-create-form" onSubmit={create} aria-busy={busy}>
      <label className="project-field">{copy.name}<input name="name" required maxLength={100} autoFocus disabled={busy} /></label>
      <fieldset className="project-kinds" disabled={busy}>
        <legend>{copy.kind}</legend>
        {[["directory", Folder, copy.ordinary, copy.directoryInfo], ["git", GitBranch, copy.git, copy.gitInfo]]
          .map(([value, Icon, name, description]) => <label key={value}>
            <input type="radio" name="kind" value={value} defaultChecked={value === "directory"} />
            <Icon size={18} /><span><strong>{name}</strong><small>{description}</small></span>
          </label>)}
      </fieldset>
      {error && <p className="project-error" role="alert">{copy[error]}</p>}
      <footer className="project-actions">
        <button className="project-button" type="button" disabled={busy} onClick={onClose}>{copy.cancel}</button>
        <button className="project-button project-primary" type="submit" disabled={busy}>{copy.create}</button>
      </footer>
    </form>
  </dialog>;
}

function ProjectError({ copy, message, onRetry }) {
  return <div className="project-feedback" role="status">
    <p>{copy[message]}</p>
    {onRetry && <button type="button" className="project-button" onClick={onRetry}>{copy.retry}</button>}
  </div>;
}

function ProjectFileBrowser({ api, copy, project, session, reloadShared }) {
  const url = `/api/projects/${project.id}`;
  const [draftFiles, setDraftFiles] = useState(null);
  const [revision, setRevision] = useState(0);
  const [editor, setEditor] = useState(null);
  const [review, setReview] = useState(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const editable = !project.git || Boolean(session);
  const files = session ? draftFiles?.items : project.files;

  useEffect(() => {
    if (!session) return;
    const controller = new AbortController();
    api(`${url}?${new URLSearchParams({ session })}`, { signal: controller.signal })
      .then(({ files }) => { if (!controller.signal.aborted) setDraftFiles({ items: files }); })
      .catch((error) => { if (!controller.signal.aborted) setDraftFiles({ error: projectError(error) }); });
    return () => controller.abort();
  }, [api, url, session, revision]);

  async function openFile(path) {
    if (editor?.path === path) return;
    setBusy(true);
    setNotice("");
    try {
      const query = new URLSearchParams({ path, ...(session && { session }) });
      const { content } = await api(`${url}/file?${query}`);
      setEditor({ path, content, savedContent: content });
    } catch (error) { setNotice(projectError(error)); }
    finally { setBusy(false); }
  }

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setNotice("");
    try {
      const { path, content } = editor;
      await api(`${url}/file`, { data: { path, content, session } });
      setEditor({ path, content, savedContent: content });
      setReview(null);
      setNotice("saved");
    } catch (error) { setNotice(projectError(error)); }
    finally { setBusy(false); }
  }

  async function merge(action) {
    setBusy(true);
    setNotice("");
    try {
      const result = await api(`${url}/merge/${action}`, { data: { session, token: review?.token, target: review?.target } });
      if (action === "preview") {
        setReview(result);
        return;
      }
      setReview(null);
      setEditor(null);
      setDraftFiles(null);
      setRevision((value) => value + 1);
      if (action === "confirm") {
        setNotice("merged");
        reloadShared();
      }
    } catch (error) {
      setReview(null);
      setNotice(projectError(error));
    } finally { setBusy(false); }
  }

  return <>
    {session && <div className="project-file-actions">
      <button type="button" className="project-button" disabled={busy || !files} onClick={() => merge("preview")}>
        <GitBranch size={16} />{copy.diff}
      </button>
    </div>}
    {notice && <ProjectError copy={copy} message={notice} />}
    {draftFiles?.error ? <ProjectError copy={copy} message={draftFiles.error} onRetry={() => {
      setDraftFiles(null);
      setRevision((value) => value + 1);
    }} /> : !files ? <p className="project-empty" role="status">{copy.loading}</p> : files.length ? (
      <div className="project-file-browser">
        <ul className="project-rows">
          {files.map((path) => <li key={path}><button className="project-row" type="button"
            aria-pressed={editor?.path === path} disabled={busy} onClick={() => openFile(path)}>
            <FileText size={17} /><span>{path}</span>
          </button></li>)}
        </ul>
        {editor ? <form className="project-editor" onSubmit={save}>
          <header><strong>{editor.path}</strong>
            <button className="icon-button" type="button" aria-label={copy.close} disabled={busy} onClick={() => setEditor(null)}><X size={17} /></button>
          </header>
          <textarea aria-label={editor.path} value={editor.content} readOnly={!editable || busy}
            onChange={(event) => setEditor({ ...editor, content: event.target.value })} rows={12} />
          {editable && <button type="submit" className="project-button project-primary"
            disabled={busy || editor.content === editor.savedContent}>{copy.save}</button>}
        </form> : <p className="project-empty">{copy.pickFile}</p>}
      </div>
    ) : <p className="project-empty">{copy.emptyFiles}</p>}
    {review && <section className="project-review" aria-label={copy.diff}>
      {review.conflicts.length ? <>
        <h3>{copy.conflicts}</h3>
        <ul>{review.conflicts.map((path) => <li key={path}>{path}</li>)}</ul>
      </> : <pre tabIndex={0}>{review.diff || copy.current}</pre>}
      <div className="project-actions">
        <button type="button" className="project-button" disabled={busy} onClick={() => setReview(null)}>{copy.close}</button>
        {review.conflicts.length ? <button type="button" className="project-button project-primary"
          disabled={busy} onClick={() => merge("sync")}>{copy.sync}</button>
          : review.diff && <button type="button" className="project-button project-primary"
            disabled={busy} onClick={() => merge("confirm")}>{copy.confirm}</button>}
      </div>
    </section>}
  </>;
}

function ProjectDetail({ summary, api, currentChat, locale, onChat, onNew, onArtifact, onBack, backRef, reviewSession }) {
  const copy = projectCopy[locale];
  const [project, setProject] = useState(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const openedFromChat = currentChat?.projectId === summary.id;
  const [tab, setTab] = useState(reviewSession ? "files" : "chats");
  const [session, setSession] = useState(reviewSession ?? "");
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
  const Kind = summary.git ? GitBranch : Folder;

  useEffect(() => {
    const controller = new AbortController();
    api(`/api/projects/${summary.id}`, { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) { setProject(value); setError(""); } })
      .catch((error) => { if (!controller.signal.aborted) setError(projectError(error)); });
    return () => controller.abort();
  }, [api, summary.id, revision]);

  return <section className="project-detail" aria-labelledby="project-name">
    <button ref={backRef} className="project-button project-back" type="button" onClick={onBack}><ArrowLeft size={16} />{copy.allProjects}</button>
    <header className="project-heading">
      <span className="project-mark"><Kind size={24} strokeWidth={1.7} /></span>
      <div><h2 id="project-name">{summary.name}</h2><p>{summary.git ? copy.git : copy.ordinary}</p></div>
      <button type="button" className="project-button project-primary" onClick={() => onNew(summary)}><Plus size={17} />{copy.newChat}</button>
    </header>
    <nav className="project-tabs" aria-label={summary.name}>
      {[["chats", MessageCircle], ["files", FolderOpen], ["artifacts", Package]].map(([key, Icon]) =>
        <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)}>
          <Icon size={16} /><span>{copy[key]}</span>{project && <small>{project[key].length}</small>}
        </button>)}
    </nav>
    <div className="project-detail-body">
      {error && <ProjectError copy={copy} message={error} onRetry={() => setRevision((value) => value + 1)} />}
      {!project && !error && <p className="project-empty" role="status">{copy.loading}</p>}
      {project && tab === "chats" && (project.chats.length ? <ul className="project-rows">
          {project.chats.map(({ id, title, updatedAt }) => <li key={id}><button type="button" className="project-row project-chat-row" onClick={() => onChat(id)}>
            <MessageCircle size={17} /><span>{title}</span>
            <time dateTime={updatedAt}>{date.format(new Date(updatedAt))}</time><ArrowUpRight size={15} />
          </button></li>)}
        </ul> : <p className="project-empty">{copy.emptyChats}</p>)}
      {project && tab === "artifacts" && (project.artifacts.length
        ? <ArtifactCards artifacts={project.artifacts} locale={locale} onPreview={onArtifact} />
        : <p className="project-empty">{copy.emptyArtifacts}</p>)}
      {project && tab === "files" && <>
        {project.git && (project.chats.length > 0 || openedFromChat) && <div className="project-version">
          <span>{copy.fileVersion}</span>
          <WorkbenchPicker label={copy.fileVersion} value={session} onChange={setSession} icon={<GitBranch size={15} aria-hidden="true" />}
            options={[{ value: "", label: copy.shared }, ...project.chats.map(({ id, title }) => ({ value: id, label: title, detail: copy.draft })),
              ...(openedFromChat && !project.chats.some(({ id }) => id === currentChat.id)
                ? [{ value: currentChat.id, label: currentChat.title, detail: copy.draft }] : []),
            ]} />
        </div>}
        <ProjectFileBrowser key={session} api={api} copy={copy} project={project} session={session}
          reloadShared={() => setRevision((value) => value + 1)} />
      </>}
    </div>
  </section>;
}

export default function Projects({ api, locale, directory, currentChat, projectId, onChat, onNew, onArtifact, reviewSession }) {
  const copy = projectCopy[locale];
  const [selectedId, setSelectedId] = useState(projectId ?? "");
  const [showDetail, setShowDetail] = useState(Boolean(projectId));
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const panel = useRef(null);
  const search = useRef(null);
  const back = useRef(null);
  const { items, loading, error, retry, add } = directory;
  const selected = items.find(({ id }) => id === selectedId) ?? items[0];
  const filter = query.trim().toLocaleLowerCase(locale);
  const visible = items.filter(({ name }) => name.toLocaleLowerCase(locale).includes(filter));

  function openProject(id) {
    setSelectedId(id);
    setShowDetail(true);
    requestAnimationFrame(() => {
      if (!back.current?.getClientRects().length) return;
      panel.current?.scrollTo({ top: 0 });
      back.current.focus({ preventScroll: true });
    });
  }

  function closeProject() {
    setShowDetail(false);
    requestAnimationFrame(() => search.current?.focus());
  }

  function created(project) {
    add(project);
    setQuery("");
    setCreating(false);
    openProject(project.id);
  }

  return <div className="project-panel" ref={panel}>
    <div className="project-content">
      <header className="project-page-header">
        <h1>{copy.title}</h1>
        <button type="button" className="project-button project-primary" onClick={() => setCreating(true)}><Plus size={18} />{copy.create}</button>
      </header>
      <div className="project-layout" data-show-detail={showDetail && Boolean(selected)}>
        <section className="project-directory" aria-label={copy.title}>
          {items.length > 0 && <label className="project-search">
            <Search size={17} /><input type="search" ref={search} aria-label={copy.search} placeholder={copy.search}
              value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>}
          {error && <ProjectError copy={copy} message="failed" onRetry={retry} />}
          {visible.length ? <ul className="project-rows">
            {visible.map(({ id, name, git }) => {
              const Icon = git ? GitBranch : Folder;
              return <li key={id}><button className="project-list-item" type="button" aria-pressed={selected?.id === id} onClick={() => openProject(id)}>
                <span className="project-mark"><Icon size={18} /></span>
                <span><strong>{name}</strong><small>{git ? copy.git : copy.ordinary}</small></span><ChevronRight size={15} />
              </button></li>;
            })}
          </ul> : (items.length || !error) && <p className="project-empty" role="status">
            {loading && !items.length ? copy.loading : items.length ? copy.noMatches : copy.noProjects}
          </p>}
        </section>
        {selected && <ProjectDetail key={selected.id} summary={selected} api={api} currentChat={currentChat} locale={locale}
          reviewSession={selected.id === projectId ? reviewSession : null}
          onChat={onChat} onNew={onNew} onArtifact={onArtifact} onBack={closeProject} backRef={back} />}
      </div>
    </div>
    {creating && <ProjectCreateDialog api={api} copy={copy} onClose={() => setCreating(false)} onCreate={created} />}
  </div>;
}
