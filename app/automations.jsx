"use client";

import { useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { clientUUID } from "./client-uuid.js";
import { ArtifactCards } from "./artifacts.jsx";
import { automationCopy } from "./automation-copy.js";
import { capabilityCopy } from "./capability-copy.js";
import { translations } from "./i18n.js";
import { skillOptions } from "./capabilities.jsx";
import { AddArtifact, AttachedArtifacts, DirectoryTree, executionCopy } from "./project-files-drawer.jsx";
import { WorkbenchPickerField } from "./workbench-picker.jsx";

const endpoint = "/api/automations";

function timeLabel(value, locale, timeZone) {
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) return "";
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone }).format(instant);
}

function TaskExecution({ projects, locale, api, value, onChange, busy }) {
  const copy = executionCopy[locale];
  const [choosing, setChoosing] = useState(false);
  const attachments = { api, locale, project: value.projectId, value: value.inputs, disabled: busy,
    onChange: (inputs) => onChange({ ...value, inputs }) };
  return <div className="automation-wide task-execution">
    <WorkbenchPickerField label={locale === "en" ? "Project" : "项目"} value={value.projectId ?? ""}
      disabled={busy} onChange={(projectId) => {
        setChoosing(false);
        onChange({ projectId: projectId || null, workDir: "", inputs: [] });
      }} options={[{ value: "", label: copy.temporary }, ...projects.map(({ id, name }) => ({ value: id, label: name }))]} />
    {value.projectId && <button type="button" className="artifact-action" disabled={busy} aria-expanded={choosing}
      onClick={() => setChoosing(!choosing)}>{copy.directory} · {value.workDir || copy.root}</button>}
    {value.projectId && choosing && <DirectoryTree key={value.projectId} api={api} copy={copy} project={value.projectId} root=""
      onChoose={(workDir) => { onChange({ ...value, workDir }); setChoosing(false); }} />}
    <div className="task-attachments">
      <AddArtifact {...attachments} />
      <AttachedArtifacts {...attachments} />
    </div>
  </div>;
}

function executionPayload({ projectId, workDir, inputs }) {
  return { projectId, workDir, artifactIds: inputs.map(({ id }) => id) };
}

function EditExecution({ task, projects, locale, api, busy, onSave }) {
  const [value, onChange] = useState({ projectId: task.project_id, workDir: task.work_dir, inputs: task.inputs });
  return <form className="automation-form" onSubmit={(event) => { event.preventDefault(); onSave(executionPayload(value)); }}>
    <TaskExecution {...{ projects, locale, api, value, onChange, busy }} />
    <button type="submit" className="automation-primary" disabled={busy}>{executionCopy[locale].saved}</button>
  </form>;
}

function TaskForm({ copy, skillCopy, models, busy, capabilities, api, onSave, projects, locale, draftInput }) {
  const [kind, setKind] = useState("cron");
  const [script, setScript] = useState(false);
  const [files, setFiles] = useState(null);
  const [scriptInput, setScriptInput] = useState("");
  const [execution, setExecution] = useState({
    projectId: draftInput?.projectId ?? null, workDir: "", inputs: draftInput ? [draftInput] : [],
  });

  useEffect(() => {
    if (!script) return;
    const controller = new AbortController();
    api("/api/workbench/files?text=1", { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setFiles(data);
    }, () => { if (!controller.signal.aborted) setFiles([]); });
    return () => controller.abort();
  }, [api, script]);
  const clientZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const selectedFile = files?.includes(scriptInput) ? scriptInput : "";
  function submit(event) {
    event.preventDefault();
    if (busy || (script && !selectedFile)) return;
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
    if (!script && projects) Object.assign(data, executionPayload(execution));
    data.skillVersionId ||= null;
    onSave(data);
  }
  return (
    <form className="automation-form" onSubmit={submit}>
      {capabilities?.scripts.includes("text-summary") && <WorkbenchPickerField label={skillCopy.automationAction}
        value={script ? "text-summary" : ""} onChange={(value) => { setScript(Boolean(value)); setScriptInput(""); }}
        options={[{ value: "", label: skillCopy.briefing }, { value: "text-summary", label: skillCopy.textSummary }]} />}
      <label>{copy.name}<input key={String(script)} type="text" name="title" required maxLength={100}
        defaultValue={script ? skillCopy.textSummary : copy.briefing} /></label>
      {script ? <WorkbenchPickerField className="automation-wide" label={skillCopy.scriptInput}
        name="scriptInput" value={selectedFile} onChange={setScriptInput} options={[
          { value: "", label: files?.length === 0 ? skillCopy.noFiles : skillCopy.selectFile, disabled: true },
          ...(files ?? []).map((name) => ({ value: name, label: name })),
        ]} /> : <>
        <label className="automation-wide">{execution.projectId || execution.inputs.length ? executionCopy[locale].objective : copy.topic}
          <textarea name="topic" maxLength={1000} rows={2} /></label>
        <WorkbenchPickerField label={copy.model} name="model" key={capabilities?.modelOptions?.defaultModel} defaultValue={
            models.find(([id, , configured]) => configured && id === capabilities?.modelOptions?.defaultModel)?.[0] ??
              models.find(([, , configured]) => configured)?.[0]}
          options={models.map(([value, label, configured]) => ({ value, label, disabled: !configured,
            detail: configured ? undefined : translations[locale].modelNotConfigured }))} />
        {capabilities?.skills.some(({ enabled }) => enabled) && <WorkbenchPickerField label={skillCopy.selectSkill}
          name="skillVersionId" options={skillOptions(capabilities.skills, skillCopy)} />}
      </>}
      {!script && projects && <TaskExecution {...{ projects, locale, api, busy }} value={execution} onChange={setExecution} />}
      <WorkbenchPickerField label={copy.cadence} name="kind" value={kind} onChange={setKind}
        options={Object.entries(copy.kind).map(([value, label]) => ({ value, label }))} />
      {kind === "cron" && (
        <>
          <label>{copy.cron}<input name="cron" required maxLength={100} defaultValue="0 9 * * *" /></label>
          <label>{copy.timezone}<input name="timezone" required maxLength={100} defaultValue="Asia/Shanghai" /></label>
        </>
      )}
      {kind === "once" && <label>{copy.time} ({clientZone})<input name="fireAt" type="datetime-local" required /></label>}
      <button className="automation-primary" type="submit" disabled={busy || (script ? !selectedFile : !models.some(([, , configured]) => configured))}>{copy.save}</button>
    </form>
  );
}

export default function AutomationPanel({ api, locale, models, highlight, onShowAll, onPreviewArtifact, onOpenRun, capabilities, projects, draftInput, clearDraftInput }) {
  const copy = automationCopy[locale];
  const runCopy = executionCopy[locale];
  const skillCopy = capabilityCopy[locale];
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [openForm, setOpenForm] = useState(false);
  const [editing, setEditing] = useState(null);
  const [section, setSection] = useState(highlight ? "runs" : "tasks");
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(null);
  const inFlight = useRef(false);
  const [version, setVersion] = useState(0);
  const formRequest = useRef(null);
  const pendingRuns = useRef(new Map());

  useEffect(() => {
    if (draftInput) {
      formRequest.current = null;
      setOpenForm(true);
      setSection("tasks");
    }
  }, [draftInput]);

  useEffect(() => {
    const controller = new AbortController();
    let next;
    async function refresh() {
      try {
        const history = await api(highlight ? `${endpoint}/runs/${encodeURIComponent(highlight)}` : endpoint,
          { signal: controller.signal });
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
  }, [api, version, highlight]);

  async function update(url, payload, done) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await api(url, { data: typeof payload === "function" ? payload() : payload });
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
    return update(`${endpoint}/tasks`, () => {
      formRequest.current ??= clientUUID();
      return { ...task, id: formRequest.current };
    }, () => {
      formRequest.current = null;
      setOpenForm(false);
      clearDraftInput();
    });
  }

  function runTask(taskId) {
    if (inFlight.current) return;
    const storageKey = `agent-workbench:manual-run:${taskId}`;
    let id = pendingRuns.current.get(taskId);
    return update(`${endpoint}/tasks/${taskId}/run`, () => {
      if (!id) {
        try { id = sessionStorage.getItem(storageKey); } catch {}
        if (!id || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) id = clientUUID();
        pendingRuns.current.set(taskId, id);
        try { sessionStorage.setItem(storageKey, id); } catch {}
      }
      return { id };
    }, (result) => {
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
          {highlight ? <button type="button" className="automation-button" onClick={onShowAll}>{copy.history}</button> :
          <button type="button" className="automation-primary" onClick={() => {
            if (openForm) clearDraftInput();
            setOpenForm(!openForm);
          }}>
            {openForm ? copy.close : <><Plus size={16} />{copy.newTask}</>}
          </button>}
        </div>
        {openForm && <TaskForm key={draftInput?.id ?? "new"} {...{ copy, skillCopy, models, busy, capabilities, api, projects, locale, draftInput }}
          onSave={newTask} />}
        {error && <p role="status" className="chat-notice">{runCopy[error] || skillCopy.errors[error] || copy.errors[error] || copy.errors.unavailable}</p>}
        {!highlight && <div className="automation-tabs">
          <button type="button" className="automation-button" aria-pressed={section === "tasks"} onClick={() => setSection("tasks")}>{copy.taskList}</button>
          <button type="button" className="automation-button" aria-pressed={section === "runs"} onClick={() => setSection("runs")}>{copy.history}</button>
        </div>}
        {!data ? <p role="status" className="automation-empty">{copy.loading}</p> : section === "tasks" ? (
          data.tasks.length ? <ul className="automation-list">{data.tasks.map((task) => (
            <li key={task.id} className="automation-card">
              <div className="automation-row">
                <div>
                  <h2>{task.title}</h2>
                  <p>{copy.kind[task.kind]} · {copy.status[task.status]}
                    {task.ops_paused && ` · ${copy.opsPaused}`}
                    {task.script_id && ` · ${skillCopy.textSummary}`}
                    {task.cron && ` · ${task.cron} · ${task.timezone}`}
                    {task.fire_at && ` · ${timeLabel(task.fire_at, locale, task.timezone)} · ${task.timezone}`}
                  </p>
                  {task.project_id && <p>{projects?.find(({ id }) => id === task.project_id)?.name} · {task.work_dir || runCopy.root}</p>}
                  {task.inputs?.length > 0 && <p>{runCopy.inputs} · {task.inputs.map(({ name, sha256 }) => `${name} (${sha256.slice(0, 8)})`).join(" · ")}</p>}
                </div>
                <div className="automation-controls">
                  {projects && !task.script_id && <button type="button" className="automation-button"
                    aria-expanded={editing === task.id} onClick={() => setEditing(editing === task.id ? null : task.id)}>{runCopy.configure}</button>}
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
              {projects && editing === task.id && <EditExecution key={task.id} {...{ task, projects, locale, api, busy }}
                onSave={(payload) => update(`${endpoint}/tasks/${task.id}/execution`, payload, () => setEditing(null))} />}
            </li>
          ))}</ul> : <p className="automation-empty">{copy.none}</p>
        ) : (
          data.runs.length ? <ul className="automation-list">{data.runs.map((run) => (
            <li key={run.id} className={"automation-card" + (run.id === highlight ? " automation-highlight" : "")}>
              <div className="automation-row">
                <div>
                  <h2>{run.title}</h2>
                  <p>{runCopy[run.approval_state] || copy.status[run.status]} · {copy.source[run.source]} · {timeLabel(run.scheduled_for || run.created_at, locale)}
                    {run.script_exit_code != null && ` · ${skillCopy.exitCode} ${run.script_exit_code}`}</p>
                  {(run.error || run.status === "skipped") && <p className="automation-error">
                    {runCopy[run.error] || skillCopy.errors[run.error] || copy.errors[run.error || "skipped"] ||
                      translations[locale].errors[run.error] || copy.errors.unavailable}</p>}
                </div>
                <div className="automation-controls">
                  {run.execution_session && <button type="button" className="automation-button"
                    onClick={() => onOpenRun(run.execution_session)}>{runCopy.details}</button>}
                  {["queued", "running"].includes(run.status) && (
                    <button type="button" className="automation-button" disabled={busy || cancelling === run.id}
                      onClick={() => update(`${endpoint}/runs/${run.id}/cancel`, {}, () => setCancelling(run.id))}>
                      {cancelling === run.id ? copy.cancelRequested : copy.cancel}
                    </button>
                  )}
                </div>
              </div>
              {run.artifacts?.length > 0 && <ArtifactCards artifacts={run.artifacts} locale={locale} onPreview={onPreviewArtifact} />}
            </li>
          ))}</ul> : <p className="automation-empty">{copy.noRuns}</p>
        )}
      </section>
    </div>
  );
}
