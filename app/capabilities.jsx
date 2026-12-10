"use client";

import { useEffect, useState } from "react";
import { capabilityCopy } from "./capability-copy.js";

const endpoint = "/api/capabilities";

export function SkillOptions({ skills, copy }) {
  return <>
    <option value="">{copy.automatic}</option>
    {skills.filter(({ enabled }) => enabled).map(({ id, name, version }) =>
      <option key={id} value={id}>{name} · {version}</option>)}
  </>;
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

function Skills({ skills, copy, busy, mutate, refresh, canManage }) {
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
      {canManage && <button type="button" className="automation-primary" onClick={() => setImporting(!importing)}>
        {importing ? copy.cancel : copy.import}
      </button>}
    </div>
    {canManage && importing && <form className="automation-form" onSubmit={submit}>
      <label>{copy.skillFile}<input name="markdown" type="file" accept=".md,text/markdown,text/plain" required /></label>
      <label>{copy.version}<input name="version" required maxLength={40} placeholder="1.0.0" /></label>
      <label className="automation-wide">{copy.keywords}<input name="keywords" maxLength={620} /></label>
      <label>{copy.attachments}<input name="files" type="file" multiple /></label>
      <label>{copy.directory}<select name="directory">
        {["references", "assets", "scripts"].map((directory) => <option key={directory}>{directory}</option>)}
      </select></label>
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
          {canManage && <button type="button" className="automation-button" disabled={busy} onClick={() => mutate(() =>
            refresh(`${endpoint}/skills/${skill.name}`, { method: "PATCH", data: { enabled: !skill.enabled } })
          )}>{skill.enabled ? copy.disable : copy.enable}</button>}
        </div>
        {skill.attachments.length > 0 && <div className="capability-attachments">
          {skill.attachments.map((path) => <a className="automation-button" key={path} download
            href={`${endpoint}/skills/${skill.id}/attachment?path=${encodeURIComponent(path)}`}>{path}</a>)}
        </div>}
      </li>
    ))}</ul> : <p className="automation-empty">{copy.noSkills}</p>}
  </>;
}

function Connection({ connection, copy, busy, mutate, refresh, api, canManage }) {
  function submit(event) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const data = { enabled: form.has("enabled") };
    if (form.has("removeCredential")) data.credential = null;
    else if (form.get("credential")) data.credential = form.get("credential");
    void mutate(async () => {
      await refresh(endpoint + "/context7", { method: "PATCH", data });
      formElement.elements.credential.value = "";
      if (formElement.elements.removeCredential) formElement.elements.removeCredential.checked = false;
    });
  }

  return <div className="capability-connection">
    <h2>Context7</h2>
    <p>{copy.contextDescription}</p>
    <div className="capability-attachments">{connection.tools.map((tool) => <code key={tool}>{tool}</code>)}</div>
    {canManage ? <form key={connection.enabled + ":" + connection.hasCredential} className="automation-form" onSubmit={submit}>
      <label className="automation-wide capability-checkbox"><input type="checkbox" name="enabled" defaultChecked={connection.enabled} />{copy.enable}</label>
      <label className="automation-wide">{copy.credential}
        <input type="password" name="credential" maxLength={512} autoComplete="new-password"
          placeholder={connection.hasCredential ? copy.replaceCredential : ""} />
      </label>
      <p>{connection.hasCredential ? copy.credentialSaved : copy.anonymous}</p>
      {connection.hasCredential && <label className="capability-checkbox">
        <input type="checkbox" name="removeCredential" />{copy.clearCredential}
      </label>}
      <div className="capability-attachments automation-wide">
        <button className="automation-primary" disabled={busy}>{copy.save}</button>
        <button type="button" className="automation-button" disabled={busy || !connection.enabled}
          onClick={() => mutate(() => api(endpoint + "/context7/check", { data: {} }), "connected")}>{copy.checkConnection}</button>
      </div>
    </form> : <p>{connection.enabled ? copy.enabled : copy.disabled}</p>}
  </div>;
}

function Memory({ memories, copy, busy, mutate, refresh }) {
  const [draft, setDraft] = useState(null);
  function submit(event) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    const id = draft.id;
    void mutate(async () => {
      const options = id ? { method: "PATCH", data } : { data };
      await refresh(id ? `${endpoint}/memory/${id}` : endpoint + "/memory", options);
      setDraft(null);
    });
  }

  return <>
    <div className="automation-heading capability-subheading">
      <p>{copy.memoryHelp}</p>
      <button type="button" className="automation-primary" onClick={() => setDraft({})}>{copy.addMemory}</button>
    </div>
    {draft && <form key={draft.id || "new"} className="automation-form" onSubmit={submit}>
      <label>{copy.memoryKind}<select name="kind" defaultValue={draft.kind || "preference"}>
        {Object.entries(copy.kinds).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <label>{copy.memoryTitle}<input name="title" required maxLength={100} defaultValue={draft.title} /></label>
      <label className="automation-wide">{copy.memoryContent}<textarea name="content" required maxLength={1200} rows={3} defaultValue={draft.content} /></label>
      <div className="capability-attachments automation-wide">
        <button type="submit" className="automation-primary" disabled={busy}>{copy.save}</button>
        <button type="button" className="automation-button" disabled={busy} onClick={() => setDraft(null)}>{copy.cancel}</button>
      </div>
    </form>}
    {memories.length ? <ul className="automation-list">{memories.map((memory) => (
      <li className="automation-card" key={memory.id}>
        <div className="automation-row">
          <div><h2>{memory.title}</h2><p>{copy.kinds[memory.kind]}</p></div>
          <div className="automation-controls">
            <button type="button" disabled={busy} className="automation-button" onClick={() => setDraft(memory)}>{copy.edit}</button>
            <button type="button" disabled={busy} className="automation-button" onClick={() => mutate(async () => {
              await refresh(`${endpoint}/memory/${memory.id}`, { method: "DELETE" });
              if (draft?.id === memory.id) setDraft(null);
            })}>{copy.remove}</button>
          </div>
        </div>
        <p className="capability-memory">{memory.content}</p>
      </li>
    ))}</ul> : <p className="automation-empty">{copy.noMemory}</p>}
  </>;
}

export default function Capabilities({ api, locale, capabilities, reload, canManage }) {
  const copy = capabilityCopy[locale];
  const [tab, setTab] = useState("skills");
  const [connection, setConnection] = useState(null);
  const [memories, setMemories] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (tab === "skills") return;
    const controller = new AbortController();
    const resource = tab === "memory" ? "memory" : "context7";
    api(`${endpoint}/${resource}`, { signal: controller.signal }).then((data) => {
      if (resource === "memory") setMemories(data);
      else setConnection(data);
    }, (failure) => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [api, tab]);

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
    else if (tab === "memory") setMemories(await api(endpoint + "/memory"));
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
        ? <Skills canManage={canManage} skills={capabilities.skills} copy={copy} busy={busy} mutate={mutate} refresh={refresh} />
        : <p className="automation-empty">{copy.loading}</p>)
        : tab === "connectors" ? (connection && <Connection canManage={canManage} connection={connection} copy={copy} busy={busy} mutate={mutate} refresh={refresh} api={api} />)
        : memories && <Memory memories={memories} copy={copy} busy={busy} mutate={mutate} refresh={refresh} />}
    </section>
  </div>;
}
