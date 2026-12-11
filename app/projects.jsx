"use client";

import { useCallback, useEffect, useState } from "react";
import { ArtifactCards } from "./artifacts.jsx";

export const projectCopy = {
  "zh-CN": {
    title: "项目", name: "项目名称", ordinary: "普通目录", create: "创建项目", choose: "选择项目",
    newChat: "在项目中开始会话", files: "共享文件树", draft: "会话工作副本", chats: "会话", artifacts: "已发布产物",
    empty: "暂无文件", edit: "编辑", save: "保存文件", diff: "审阅待合入变更", confirm: "确认合入",
    cancel: "取消审阅", sync: "同步共享版本", conflicts: "冲突文件", changed: "草稿或共享版本已变化，请重新审阅。",
    busy: "该会话正在运行，请结束运行后再编辑。", failed: "项目操作失败，请重试。",
    merged: "已合入共享分支", current: "当前没有待合入的变更",
  },
  en: {
    title: "Projects", name: "Project name", ordinary: "Shared directory", create: "Create project", choose: "Choose a project",
    newChat: "Start project chat", files: "Shared files", draft: "Chat worktree", chats: "Chats", artifacts: "Published artifacts",
    empty: "No files", edit: "Edit", save: "Save file", diff: "Review changes", confirm: "Confirm merge",
    cancel: "Cancel review", sync: "Sync shared version", conflicts: "Conflicting files", changed: "The draft or shared version changed. Review it again.",
    busy: "Wait for the current chat run to finish before editing.", failed: "Project action failed. Try again.",
    merged: "Merged into the shared branch", current: "No changes to merge",
  },
};

export default function Projects({ api, locale, currentChat, projectId, onChat, onNew, onArtifact }) {
  const copy = projectCopy[locale];
  const [list, setList] = useState([]);
  const [selected, select] = useState(projectId || "");
  const [draft, setDraft] = useState(false);
  const [project, setProject] = useState(null);
  const [editor, setEditor] = useState(null);
  const [review, setReview] = useState(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const session = selected === currentChat?.projectId ? currentChat.id : undefined;
  const scope = draft && session ? session : undefined;
  const url = `/api/projects/${selected}`;
  const failed = (error) => setNotice(error.message === "busy" ? "busy" : error.message === "projectReviewChanged" ? "changed" : "failed");
  const load = useCallback(() => api(url + (scope ? `?session=${scope}` : "")).then(setProject), [api, url, scope]);

  useEffect(() => {
    let active = true;
    api("/api/projects").then((value) => { if (active) setList(value); }).catch(() => { if (active) setNotice("failed"); });
    return () => { active = false; };
  }, [api]);
  useEffect(() => {
    let active = true;
    setEditor(null);
    setReview(null);
    setProject(null);
    if (selected) api(url + (scope ? `?session=${scope}` : ""))
      .then((value) => { if (active) setProject(value); })
      .catch((error) => { if (active) setNotice(error.message === "busy" ? "busy" : "failed"); });
    return () => { active = false; };
  }, [api, scope, selected, url]);

  async function create(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setNotice("");
    try {
      const created = await api("/api/projects", { data: { name: data.get("name"), git: data.get("kind") === "git" } });
      setList((items) => [...items, created]);
      setDraft(false);
      select(created.id);
      form.reset();
    } catch (error) { failed(error); }
    finally { setBusy(false); }
  }

  async function openFile(path) {
    const query = new URLSearchParams({ path, ...(scope && { session: scope }) });
    setNotice("");
    try { setEditor({ path, content: (await api(`${url}/file?${query}`)).content }); }
    catch (error) { failed(error); }
  }

  async function save(event) {
    event.preventDefault();
    setNotice("");
    try {
      await api(`${url}/file`, { data: { ...editor, session: scope } });
      setReview(null);
      await load();
    } catch (error) { failed(error); }
  }

  async function merge(action) {
    setBusy(true);
    setNotice("");
    try {
      const result = await api(`${url}/merge/${action}`, { data: { session, token: review?.token, target: review?.target } });
      if (action === "confirm") {
        setReview(null);
        setEditor(null);
        setNotice("merged");
        await load();
      } else if (action === "sync") {
        setReview(null);
        setEditor(null);
        await load();
      } else {
        setReview(result);
      }
    } catch (error) { setReview(null); failed(error); }
    finally { setBusy(false); }
  }

  return <section className="project-panel">
    <h1>{copy.title}</h1>
    <div className="project-toolbar">
      <label>{copy.choose}<select value={selected} onChange={(e) => { setDraft(false); setNotice(""); select(e.target.value); }}>
        <option value="">{copy.choose}</option>
        {list.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
      </select></label>
      <form onSubmit={create}>
        <label>{copy.name}<input name="name" maxLength={100} required /></label>
        <select name="kind" aria-label={copy.create}><option value="directory">{copy.ordinary}</option><option value="git">Git</option></select>
        <button disabled={busy}>{copy.create}</button>
      </form>
    </div>
    {notice && <p className="chat-notice" role="status">{copy[notice]}</p>}
    {project && <>
      <button onClick={() => onNew(project)}>{copy.newChat}</button>
      <h2>{copy.chats}</h2>
      <ul className="file-list">{project.chats.map(({ id, title }) =>
        <li key={id}><button onClick={() => onChat(id)}>{title}</button></li>)}</ul>
      <h2>{scope ? copy.draft : copy.files}</h2>
      {session && project.git && <label><input type="checkbox" checked={draft} onChange={(event) => setDraft(event.target.checked)} /> {copy.draft}</label>}
      {project.files.length ? <ul className="file-list">{project.files.map((path) =>
        <li key={path}><button onClick={() => openFile(path)}>{path}</button></li>)}</ul> : <p>{copy.empty}</p>}
      {editor && <form className="project-editor" onSubmit={save}>
        <label>{editor.path}<textarea aria-label={editor.path} value={editor.content} readOnly={project.git && !scope}
          onChange={(event) => setEditor({ ...editor, content: event.target.value })} rows={12} /></label>
        {(!project.git || scope) && <button>{copy.save}</button>}
      </form>}
      {scope && <button disabled={busy} onClick={() => merge("preview")}>{copy.diff}</button>}
      {review && <section className="project-review">
        {review.conflicts.length ? <>
          <h3>{copy.conflicts}</h3>
          <ul>{review.conflicts.map((path) => <li key={path}>{path}</li>)}</ul>
          <button disabled={busy} onClick={() => merge("sync")}>{copy.sync}</button>
        </> : <>
          <pre tabIndex={0}>{review.diff || copy.current}</pre>
          {review.diff && <button disabled={busy} onClick={() => merge("confirm")}>{copy.confirm}</button>}
        </>}
        <button disabled={busy} onClick={() => setReview(null)}>{copy.cancel}</button>
      </section>}
      <h2>{copy.artifacts}</h2>
      <ArtifactCards artifacts={project.artifacts} locale={locale} onPreview={onArtifact} />
    </>}
  </section>;
}
