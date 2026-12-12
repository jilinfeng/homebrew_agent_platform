"use client";

import ReactMarkdown from "react-markdown";
import { useEffect, useState } from "react";
import { capabilityCopy } from "./capability-copy.js";
import { WorkbenchPickerField } from "./workbench-picker.jsx";

const endpoint = "/api/capabilities";

export function skillOptions(skills, copy) {
  return [{ value: "", label: copy.automatic }, ...skills.filter(({ enabled }) => enabled).map(({ id, name, version }) =>
    ({ value: id, label: `${name} · ${version}` }))];
}

async function encodeAttachments(files, directory) {
  if (files.length > 16 || files.some(({ size }) => size > 64000) ||
      files.reduce((sum, { size }) => sum + size, 0) > 256000) throw new Error("invalidSkill");
  return Promise.all(files.map((file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ path: `${directory}/${file.name}`, data: reader.result.split(",")[1] });
    reader.onerror = () => reject(new Error("invalidSkill"));
    reader.readAsDataURL(file);
  })));
}

function Skills({ skills, copy, busy, mutate, refresh }) {
  const [importing, setImporting] = useState(false);

  function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void mutate(async () => {
      const skillFile = form.get("markdown");
      if (!skillFile?.size || skillFile.size > 24000) throw new Error("invalidSkill");
      const files = form.getAll("files").filter(({ name }) => name);
      const data = {
        markdown: await skillFile.text(),
        version: form.get("version").trim(),
        keywords: form.get("keywords").split(/[,，]/u).map((value) => value.trim()).filter(Boolean),
        attachments: await encodeAttachments(files, form.get("directory")),
      };
      await refresh(endpoint + "/skills", { data });
      setImporting(false);
    });
  }

  return <>
    <div className="automation-heading capability-subheading">
      <h2>{copy.versions}</h2>
      <button type="button" className="automation-primary" onClick={() => setImporting(!importing)}>
        {importing ? copy.cancel : copy.import}
      </button>
    </div>
    {importing && <form className="automation-form" onSubmit={submit}>
      <label>{copy.skillFile}<input name="markdown" type="file" accept=".md,text/markdown,text/plain" required /></label>
      <label>{copy.version}<input name="version" required maxLength={40} placeholder="1.0.0" /></label>
      <label className="automation-wide">{copy.keywords}<input name="keywords" maxLength={620} /></label>
      <label>{copy.attachments}<input name="files" type="file" multiple /></label>
      <WorkbenchPickerField label={copy.directory} name="directory"
        options={["references", "assets", "scripts"].map((directory) => ({ value: directory, label: directory }))} />
      <button type="submit" className="automation-primary" disabled={busy}>{copy.save}</button>
    </form>}
    {skills.length ? <ul className="automation-list">{skills.map((skill) => (
      <li key={skill.id} className="automation-card">
        <div className="automation-row">
          <div>
            <h2>{skill.name} · {skill.version}</h2>
            <p>{skill.description}</p>
            <p>{skill.enabled ? copy.enabled : copy.disabled}
              {skill.manualOnly ? ` · ${copy.manualOnly}` : skill.keywords.length ? ` · ${skill.keywords.join(" · ")}` : ""}
            </p>
          </div>
          <button type="button" className="automation-button" disabled={busy} onClick={() => mutate(() =>
            refresh(`${endpoint}/skills/${skill.name}`, { method: "PATCH", data: { enabled: !skill.enabled } })
          )}>{skill.enabled ? copy.disable : copy.enable}</button>
        </div>
        {skill.attachments.length > 0 && <div className="capability-attachments">
          {skill.attachments.map((path) => <a className="automation-button" key={path} download
            href={`${endpoint}/skills/${skill.id}/attachment?path=${encodeURIComponent(path)}`}>{path}</a>)}
        </div>}
      </li>
    ))}</ul> : <p className="automation-empty">{copy.noSkills}</p>}
  </>;
}

function Connection({ connection, copy, busy, mutate, api }) {
  return <div className="capability-connection">
    <h2>Context7</h2>
    <p>{copy.contextDescription}</p>
    <div className="capability-attachments">{connection.tools.map((tool) => <code key={tool}>{tool}</code>)}</div>
    <p>{connection.enabled ? copy.enabled : connection.hasCredential ? copy.disabled : copy.credentialMissing}</p>
    <p>{copy.managedByAdmin}</p>
    <button type="button" className="automation-button" disabled={busy || !connection.enabled}
      onClick={() => mutate(() => api(endpoint + "/context7/check", { data: {} }), "connected")}>{copy.checkConnection}</button>
  </div>;
}

function MemorySettings({ api, project, locale, busy, mutate }) {
  const [settings, setSettings] = useState(null);
  const zh = locale === "zh-CN";
  const path = endpoint + "/memory-settings";
  useEffect(() => {
    const controller = new AbortController();
    api(path, { signal: controller.signal }).then(setSettings, () => {
      if (!controller.signal.aborted) setSettings(false);
    });
    return () => controller.abort();
  }, [api]);
  if (settings === false) return <p role="alert">{zh ? "记忆设置加载失败，请重新打开此页。" : "Reopen this page to retry loading memory settings."}</p>;
  if (!settings) return null;
  const update = (patch) => mutate(async () => {
    const data = { ...settings, ...patch };
    if (!data.enabled || !data.models.includes(data.organizer)) data.automatic = false;
    if (!data.automatic) data.semantic = false;
    const result = await api(path, { method: "PATCH", data });
    setSettings(result);
  });
  const toggle = (values, key) => values.includes(key) ? values.filter((i) => i !== key) : [...values, key];
  return <div className="memory-settings">
    <label><input type="checkbox" checked={settings.enabled} disabled={busy}
      onChange={() => update({ enabled: !settings.enabled })} />{zh ? "使用记忆" : "Use memories"}</label>
    {project && <label><input type="checkbox" checked={!settings.excluded.includes(project)}
      disabled={busy || !settings.enabled} onChange={() => update({ excluded: toggle(settings.excluded, project) })} />
      {zh ? "在此项目使用" : "Use in this project"}</label>}
    <span>{zh ? "允许接收记忆的模型（所有项目）" : "Allow memory access across projects"}</span>
    {Object.entries(settings.destinations).map(([model, { origin, id }]) => <label key={model} title={id}>
      <input type="checkbox" disabled={busy || !settings.enabled} checked={settings.models.includes(model)}
        onChange={() => update({ models: toggle(settings.models, model) })} />{model} · {origin}</label>)}
    <label><input type="checkbox" checked={settings.automatic}
      disabled={busy || !settings.enabled || !settings.models.includes(settings.organizer)}
      onChange={() => update({ automatic: !settings.automatic })} />{zh ? "后台自动整理" : "Organize automatically"}</label>
    <small>{settings.organizer ? (zh
      ? `允许 ${settings.organizer}（${settings.destinations[settings.organizer].origin}）处理开启后的新对话片段，含其他模型的对话。关闭后清空待整理内容，保留已保存记忆。`
      : `Allow ${settings.organizer} at ${settings.destinations[settings.organizer].origin} to process new chat excerpts across models. Turning off clears pending work and keeps saved notes.`)
      : (zh ? "管理员尚未配置整理模型。" : "No organizer configured.")}</small>
    {settings.semanticAvailable && <>
      <label><input type="checkbox" checked={settings.semantic} disabled={busy || !settings.automatic}
        onChange={() => update({ semantic: !settings.semantic })} />{zh ? "语义整理（试用）" : "Semantic organization (preview)"}</label>
      <small>{zh
        ? `允许 ${settings.destinations[settings.organizer].id}（${settings.destinations[settings.organizer].origin}）理解新的用户短句，并接收同一范围的记忆标题、摘要或无摘要的短正文，含手工和锁定条目。关闭后恢复基础整理。`
        : `Allow ${settings.destinations[settings.organizer].id} at ${settings.destinations[settings.organizer].origin} to match new user statements against same-scope titles and summaries or short text, including manual and locked notes. Disable to return to basic filtering.`}</small>
    </>}
    {!settings.models.length && <small>{zh ? "请勾选模型以启用会话和定时任务召回。" : "Select a model to enable recall for chats and scheduled tasks."}</small>}
  </div>;
}

function Memory({ api, locale, memories, copy, busy, mutate, refresh, projects, project, selectProject }) {
  const [draft, setDraft] = useState(null);
  const [query, setQuery] = useState("");
  const [preview, setPreview] = useState(false);
  const choose = (item) => { setDraft(item); setPreview(false); };
  const zh = locale === "zh-CN";
  const [archived, setArchived] = useState(false);
  const [neverLearn, setNeverLearn] = useState(false);
  const scopeName = projects.find((p) => p.id === project)?.name || copy.personal;
  const scopeAction = (data) => mutate(() => refresh(endpoint + "/memory-scope", {
    method: "POST", data: { ...data, projectId: project || null },
  }));
  const stages = zh ? { active: "活跃", long: "长期", archived: "已归档" }
    : { active: "Active", long: "Long-term", archived: "Archived" };
  const isArchived = (item) => item.stage === "archived" || item.expired === true;
  const count = memories.filter(isArchived).length;
  const manage = (item, action) => mutate(() => refresh(endpoint + "/memory/" + item.id, {
    method: "PATCH", data: { action, revision: item.revision, projectId: project || null },
  }));
  const filtered = memories.filter((item) => isArchived(item) === archived).filter((m) => [m.title, m.content, m.summary, copy.kinds[m.kind]].join(" ")
    .toLowerCase().includes(query.trim().toLowerCase()));

  function submit(event) {
    event.preventDefault();
    const data = { ...Object.fromEntries(new FormData(event.currentTarget)),
      projectId: project || null, revision: draft.revision, locked: draft.locked, content: draft.content };
    const id = draft.id;
    void mutate(async () => {
      await refresh(id ? `${endpoint}/memory/${id}` : endpoint + "/memory", { method: id ? "PATCH" : "POST", data });
      setDraft(null);
    });
  }
  return <>
    <div className="automation-heading capability-subheading">
      <p>{copy.memoryHelp}</p>
      <button type="button" disabled={busy || !!draft} className="automation-primary"
        onClick={() => { setArchived(false); choose({ locked: true, content: "" }); }}>{copy.addMemory}</button>
    </div>
    <div className="automation-form">
      <WorkbenchPickerField label={copy.scope} value={project} disabled={busy || !!draft} onChange={selectProject}
        options={[{ value: "", label: copy.personal }, ...projects.map(({ id, name }) => ({ value: id, label: name }))]} />
      <label>{copy.search}<input type="search" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
    </div>
    <MemorySettings api={api} project={project} locale={locale} busy={busy} mutate={mutate} />
    <div className="automation-tabs">
      <button type="button" className="automation-button" aria-pressed={!archived} disabled={busy || !!draft}
        onClick={() => setArchived(false)}>{zh ? "使用中" : "In use"} · {memories.length - count}</button>
      <button type="button" className="automation-button" aria-pressed={archived} disabled={busy || !!draft}
        onClick={() => setArchived(true)}>{zh ? "归档" : "Archive"} · {count}</button>
    </div>
    <details className="memory-management">
      <summary>{zh ? "遗忘与清理" : "Forget and clear"} · {scopeName}</summary>
      <label><input type="checkbox" checked={neverLearn} onChange={() => setNeverLearn(!neverLearn)} />
        {zh ? "逐条删除时，禁止重新学习同一标题" : "Block learning the same title when deleting a note"}</label>
      <div className="automation-controls">
        <button type="button" className="automation-button" disabled={busy || !!draft} onClick={() => {
          const title = window.prompt(zh ? "输入已禁止学习的完整标题" : "Enter the exact blocked title");
          if (title?.trim()) void scopeAction({ action: "allow", title });
        }}>{zh ? "按标题解除禁止" : "Unblock a title"}</button>
        <button type="button" className="automation-button" disabled={busy || !!draft} onClick={() => {
          if (window.confirm(zh ? `永久清空「${scopeName}」全部 ${memories.length} 条记忆（含归档和历史版本）？此操作无法撤销。`
            : `Permanently clear all ${memories.length} notes, archives and old versions in ${scopeName}? This cannot be undone.`)) {
            void scopeAction({ action: "clear", versions: memories.map((m) => [m.id, m.revision]) });
          }
        }}>{zh ? "清空本范围" : "Clear this scope"}</button>
      </div>
    </details>
    {archived && <p className="automation-empty">{zh
      ? "归档后停止召回，保留 90 天。恢复后转为锁定的长期记忆。"
      : "Archived notes are excluded from recall for 90 days, then deleted. Restoring locks them as long-term notes."}</p>}
    {draft && <form key={draft.id || "new"} className="automation-form" onSubmit={submit}>
      <WorkbenchPickerField label={copy.memoryKind} name="kind" defaultValue={draft.kind || "preference"}
        options={Object.entries(copy.kinds).map(([value, label]) => ({ value, label }))} />
      <label>{copy.memoryTitle}<input name="title" required maxLength={100} defaultValue={draft.title} /></label>
      <label className="automation-wide">{copy.summary}<input name="summary" maxLength={160} defaultValue={draft.summary} /></label>
      <label className="automation-wide">{copy.memoryContent} · Markdown
        <textarea rows={7} hidden={preview} value={draft.content}
          onChange={(event) => setDraft({ ...draft, content: event.target.value })} /></label>
      {preview && <div className="automation-wide"><Markdown text={draft.content} /></div>}
      <div className="capability-attachments automation-wide">
        <button type="submit" className="automation-primary" disabled={busy || !draft.content.trim()}>{copy.save}</button>
        <button type="button" className="automation-button" onClick={() => setPreview(!preview)}>{preview ? copy.edit : copy.preview}</button>
        <button type="button" className="automation-button" aria-pressed={draft.locked}
          onClick={() => setDraft({ ...draft, locked: !draft.locked })}>{draft.locked ? copy.locked : copy.unlocked}</button>
        <button type="button" disabled={busy} className="automation-button" onClick={() => setDraft(null)}>{copy.cancel}</button>
      </div>
    </form>}
    {filtered.length ? <ul className="automation-list">{filtered.map((memory) => (
      <li className="automation-card" key={memory.id}>
        <div className="automation-row">
          <div><h2>{memory.title}</h2><p>{stages[memory.stage]} · {copy.kinds[memory.kind]} · v{memory.revision} · {memory.locked ? copy.locked : copy.unlocked}</p></div>
          <div className="automation-controls">
            {!archived && <button type="button" disabled={busy || !!draft} className="automation-button" onClick={() => choose(memory)}>{copy.edit}</button>}
            {memory.canUndo && !archived && <button type="button" disabled={busy || !!draft} className="automation-button" onClick={() => {
              if (window.confirm(zh ? "撤销最近一次自动纠正，并锁定恢复的内容？" : "Undo the last automatic correction and lock the restored text?")) void manage(memory, "undo");
            }}>{zh ? "撤销自动纠正" : "Undo correction"}</button>}
            <button type="button" disabled={busy || !!draft || (memory.stage === "archived" && memory.expired)}
              className="automation-button" onClick={() => manage(memory, archived ? "restore" : "archive")}>
              {archived ? (zh ? "恢复" : "Restore") : (zh ? "归档" : "Archive")}</button>
            <button type="button" disabled={busy || !!draft} className="automation-button" onClick={() => {
              if (window.confirm(copy.confirmDelete + (neverLearn ? (zh ? " 将同时禁止重新学习同一标题。" : " This title will be blocked.") : ""))) void mutate(() => refresh(`${endpoint}/memory/${memory.id}`, {
                method: "DELETE", data: { revision: memory.revision, neverLearn, projectId: project || null },
              }));
            }}>{copy.remove}</button>
          </div>
        </div>
        {memory.sourceRun && <small>{zh ? "自动整理" : "Automatically saved"} · {memory.evidence.length}
          {zh ? " 个会话支持" : " supporting sessions"} · {zh ? "最近来源轮次 " : "Latest source turn "}{memory.sourceRun}</small>}
        {memory.deadline && <p>{memory.stage === "archived" ? (zh ? "清理日期" : "Purge date") : (zh ? "预计归档" : "Archive date")}
          {" · "}{new Date(memory.deadline).toLocaleDateString(locale)}</p>}
        {memory.summary && <p>{memory.summary}</p>}
        {!memory.summary && new TextEncoder().encode(memory.content).length > 550 && <small>{locale === "zh-CN"
          ? "正文较长，建议添加短摘要，方便自动召回。仍可按关键词检索全文。"
          : "Add a short summary for recall. The full note remains searchable."}</small>}
        <Markdown text={memory.content} />
      </li>
    ))}</ul> : <p className="automation-empty">{query ? copy.noMatches : copy.noMemory}</p>}
  </>;
}

function Markdown({ text }) {
  return <div className="assistant-content capability-memory">
    <ReactMarkdown skipHtml components={{ img: ({ alt }) => <span>{alt}</span>, a: ({ children }) => <span>{children}</span> }}>
      {text}
    </ReactMarkdown>
  </div>;
}

export default function Capabilities({ api, locale, capabilities, reload, projects = [] }) {
  const copy = capabilityCopy[locale];
  const [tab, setTab] = useState("skills");
  const [connection, setConnection] = useState(null);
  const [project, setProject] = useState("");
  const memoryPath = project ? `memory?projectId=${project}` : "memory";
  const [memories, setMemories] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (tab === "skills") return;
    const controller = new AbortController();
    const resource = tab === "memory" ? memoryPath : "context7";
    api(`${endpoint}/${resource}`, { signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return;
      if (tab === "memory") setMemories(data);
      else setConnection(data);
    }, (failure) => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [api, tab, memoryPath]);

  async function mutate(operation, success = "saved") {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage(null);
    try {
      await operation();
      setMessage(success);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  async function refresh(url, options) {
    const result = await api(url, options);
    if (tab === "skills") await reload();
    else if (tab === "memory") setMemories(await api(endpoint + "/" + memoryPath));
    else setConnection(result);
  }

  return <div className="automation-view">
    <section className="automation-content" aria-labelledby="capability-title">
      <div className="automation-heading"><h1 id="capability-title">{copy.title}</h1></div>
      <div className="automation-tabs">
        {["skills", "connectors", "memory"].map((item) => <button type="button" key={item} className="automation-button"
          disabled={busy} aria-pressed={tab === item} onClick={() => { setTab(item); setError(""); setMessage(null); }}>{copy[item]}</button>)}
      </div>
      {error ? <p role="status" className="chat-notice">{copy.errors[error] || copy.capabilityError}</p>
        : message && <p role="status" className="automation-empty">{copy[message]}</p>}
      {tab === "skills" ? (capabilities
        ? <Skills skills={capabilities.skills} copy={copy} busy={busy} mutate={mutate} refresh={refresh} />
        : <p className="automation-empty">{copy.loading}</p>)
        : tab === "connectors" ? (connection && <Connection connection={connection} copy={copy} busy={busy} mutate={mutate} api={api} />)
        : memories && <Memory api={api} locale={locale} projects={projects} project={project} selectProject={(id) => { setMemories(null); setProject(id); }} memories={memories} copy={copy} busy={busy} mutate={mutate} refresh={refresh} />}
    </section>
  </div>;
}
