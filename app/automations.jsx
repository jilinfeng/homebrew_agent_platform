"use client";

import { useEffect, useRef, useState } from "react";
import { Download, Plus } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { automationCopy } from "./automation-copy.js";
import { capabilityCopy } from "./capability-copy.js";
import { SkillOptions } from "./capabilities.jsx";

const endpoint = "/api/automations";
const reportURL = (id) => `${endpoint}/runs/${id}/report`;

function timeLabel(value, locale, timeZone) {
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) return "";
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone }).format(instant);
}

function TaskForm({ copy, skillCopy, models, busy, capabilities, api, onSave }) {
  const [kind, setKind] = useState("cron");
  const [script, setScript] = useState(false);
  const [files, setFiles] = useState(null);

  useEffect(() => {
    if (!script) return;
    const controller = new AbortController();
    api("/api/workbench/files", { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setFiles(data);
    }, () => { if (!controller.signal.aborted) setFiles([]); });
    return () => controller.abort();
  }, [api, script]);
  const clientZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  function submit(event) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    if (kind === "once") {
      const instant = new Date(data.fireAt);
      if (Number.isFinite(instant.getTime())) data.fireAt = instant.toISOString();
      data.timezone = clientZone;
    }
    if (script) {
      data.scriptId = "text-summary";
      data.model = "qwen";
    }
    data.skillVersionId ||= null;
    onSave(data);
  }
  return (
    <form className="automation-form" onSubmit={submit}>
      {capabilities?.scripts.includes("text-summary") && <label>{skillCopy.automationAction}
        <select value={script ? "text-summary" : ""} onChange={(event) => setScript(Boolean(event.target.value))}>
          <option value="">{skillCopy.briefing}</option><option value="text-summary">{skillCopy.textSummary}</option>
        </select>
      </label>}
      <label>{copy.name}<input key={String(script)} type="text" name="title" required maxLength={100}
        defaultValue={script ? skillCopy.textSummary : copy.briefing} /></label>
      {script ? <label className="automation-wide">{skillCopy.scriptInput}
        <select name="scriptInput" required defaultValue="">
          <option value="">{files?.length === 0 ? skillCopy.noFiles : skillCopy.selectFile}</option>
          {files?.map((name) => <option key={name}>{name}</option>)}
        </select>
      </label> : <>
        <label className="automation-wide">{copy.topic}<textarea name="topic" maxLength={1000} rows={2} /></label>
        <label>{copy.model}
          <select name="model">{models.map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select>
        </label>
        {capabilities?.skills.some(({ enabled }) => enabled) && <label>{skillCopy.selectSkill}
          <select name="skillVersionId"><SkillOptions skills={capabilities.skills} copy={skillCopy} /></select>
        </label>}
      </>}
      <label>{copy.cadence}
        <select name="kind" value={kind} onChange={(event) => setKind(event.target.value)}>
          {Object.entries(copy.kind).map(([id, name]) => <option value={id} key={id}>{name}</option>)}
        </select>
      </label>
      {kind === "cron" && (
        <>
          <label>{copy.cron}<input name="cron" required maxLength={100} defaultValue="0 9 * * *" /></label>
          <label>{copy.timezone}<input name="timezone" required maxLength={100} defaultValue="Asia/Shanghai" /></label>
        </>
      )}
      {kind === "once" && <label>{copy.time} ({clientZone})<input name="fireAt" type="datetime-local" required /></label>}
      <button className="automation-primary" type="submit" disabled={busy || (script && !files?.length)}>{copy.save}</button>
    </form>
  );
}

function RunReport({ id, title, copy, components, onClose }) {
  const [text, setText] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch(reportURL(id), { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error();
        return response.text();
      })
      .then(setText)
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [id]);
  return (
    <section className="automation-card automation-report" aria-label={copy.report}>
      <div className="automation-heading">
        <h2>{title}</h2>
        <div className="automation-controls">
          <a className="automation-button" href={reportURL(id)} download><Download size={15} />{copy.download}</a>
          <button className="automation-button" type="button" onClick={onClose}>{copy.close}</button>
        </div>
      </div>
      <div className="assistant-content">
        {text ? <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>{text}</ReactMarkdown>
          : <p role="status">{failed ? copy.errors.unavailable : copy.loading}</p>}
      </div>
    </section>
  );
}

export default function AutomationPanel({ api, locale, models, highlight, markdownComponents, capabilities }) {
  const copy = automationCopy[locale];
  const skillCopy = capabilityCopy[locale];
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [openForm, setOpenForm] = useState(false);
  const [section, setSection] = useState(highlight ? "runs" : "tasks");
  const [report, setReport] = useState(null);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(null);
  const inFlight = useRef(false);
  const [version, setVersion] = useState(0);
  const formRequest = useRef(null);
  const pendingRuns = useRef(new Map());

  useEffect(() => {
    const controller = new AbortController();
    let next;
    async function refresh() {
      try {
        const history = await api(endpoint, { signal: controller.signal });
        if (!controller.signal.aborted) {
          setData(history);
          setError((value) => value === "historyUnavailable" ? "" : value);
        }
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure.message === "signedOut" ? "signedOut" : "historyUnavailable");
      } finally {
        if (!controller.signal.aborted) next = setTimeout(refresh, 2200);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(next); };
  }, [api, version]);

  async function update(url, payload, done) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await api(url, { data: payload });
      done?.(result);
      setVersion((value) => value + 1);
    } catch (failure) {
      setError(failure.message);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function newTask(task) {
    formRequest.current ??= crypto.randomUUID();
    return update(`${endpoint}/tasks`, { ...task, id: formRequest.current }, () => {
      formRequest.current = null;
      setOpenForm(false);
    });
  }

  function runTask(taskId) {
    if (inFlight.current) return;
    const storageKey = `agent-workbench:manual-run:${taskId}`;
    let id = pendingRuns.current.get(taskId);
    if (!id) {
      try { id = sessionStorage.getItem(storageKey); } catch {}
      if (!id || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) id = crypto.randomUUID();
      pendingRuns.current.set(taskId, id);
      try { sessionStorage.setItem(storageKey, id); } catch {}
    }
    return update(`${endpoint}/tasks/${taskId}/run`, { id }, (result) => {
      if (result?.id !== id) throw new Error("unavailable");
      pendingRuns.current.delete(taskId);
      try { sessionStorage.removeItem(storageKey); } catch {}
      setSection("runs");
    });
  }

  return (
    <div className="automation-view">
      <section className="automation-content" aria-labelledby="automation-title">
        <div className="automation-heading">
          <h1 id="automation-title">{copy.title}</h1>
          <button type="button" className="automation-primary" onClick={() => setOpenForm((open) => !open)}>
            {openForm ? copy.close : <><Plus size={16} />{copy.newTask}</>}
          </button>
        </div>
        {openForm && <TaskForm copy={copy} skillCopy={skillCopy} models={models} busy={busy} onSave={newTask} capabilities={capabilities} api={api} />}
        {error && <p role="status" className="chat-notice">{skillCopy.errors[error] || copy.errors[error] || copy.errors.unavailable}</p>}
        <div className="automation-tabs">
          <button type="button" className="automation-button" aria-pressed={section === "tasks"} onClick={() => setSection("tasks")}>{copy.taskList}</button>
          <button type="button" className="automation-button" aria-pressed={section === "runs"} onClick={() => setSection("runs")}>{copy.history}</button>
        </div>
        {!data ? <p role="status" className="automation-empty">{copy.loading}</p> : section === "tasks" ? (
          data.tasks.length ? <ul className="automation-list">{data.tasks.map((task) => (
            <li key={task.id} className="automation-card">
              <div className="automation-row">
                <div>
                  <h2>{task.title}</h2>
                  <p>{copy.kind[task.kind]} · {copy.status[task.status]}
                    {task.script_id && ` · ${skillCopy.textSummary}`}
                    {task.cron && ` · ${task.cron} · ${task.timezone}`}
                    {task.fire_at && ` · ${timeLabel(task.fire_at, locale, task.timezone)} · ${task.timezone}`}
                  </p>
                </div>
                <div className="automation-controls">
                  {task.kind !== "manual" && task.status !== "finished" && (
                    <button type="button" className="automation-button" disabled={busy}
                      onClick={() => update(`${endpoint}/tasks/${task.id}/${task.status === "paused" ? "resume" : "pause"}`, {})}>
                      {task.status === "paused" ? copy.resume : copy.pause}
                    </button>
                  )}
                  <button type="button" className="automation-button" disabled={busy}
                    onClick={() => runTask(task.id)}>
                    {copy.run}
                  </button>
                </div>
              </div>
            </li>
          ))}</ul> : <p className="automation-empty">{copy.none}</p>
        ) : (
          data.runs.length ? <ul className="automation-list">{data.runs.map((run) => (
            <li key={run.id} className={"automation-card" + (run.id === highlight ? " automation-highlight" : "")}>
              <div className="automation-row">
                <div>
                  <h2>{run.title}</h2>
                  <p>{copy.status[run.status]} · {copy.source[run.source]} · {timeLabel(run.scheduled_for || run.created_at, locale)}
                    {run.script_exit_code != null && ` · ${skillCopy.exitCode} ${run.script_exit_code}`}</p>
                  {(run.error || run.status === "skipped") && <p className="automation-error">{skillCopy.errors[run.error] || copy.errors[run.error || "skipped"] || copy.errors.unavailable}</p>}
                </div>
                <div className="automation-controls">
                  {["queued", "running"].includes(run.status) && (
                    <button type="button" className="automation-button" disabled={busy || cancelling === run.id}
                      onClick={() => update(`${endpoint}/runs/${run.id}/cancel`, {}, () => setCancelling(run.id))}>
                      {cancelling === run.id ? copy.cancelRequested : copy.cancel}
                    </button>
                  )}
                  {run.status === "completed" && (
                    <button type="button" className="automation-button" onClick={() => setReport(run)}>{run.script_id ? skillCopy.report : copy.report}</button>
                  )}
                </div>
              </div>
              {report?.id === run.id && <RunReport key={run.id} id={run.id} title={run.title} copy={copy}
                components={markdownComponents} onClose={() => setReport(null)} />}
            </li>
          ))}</ul> : <p className="automation-empty">{copy.noRuns}</p>
        )}
      </section>
    </div>
  );
}
