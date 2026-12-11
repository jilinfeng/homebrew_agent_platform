"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowDownRight, ArrowUp, Brain, CalendarDays, ChevronRight, FolderOpen, House, Languages, LibraryBig, ListTodo, LogOut,
  Mail, Menu, MessageCircle, Plus, Search, Sparkles, Square, X,
} from "lucide-react";
import { brandName, defaultLocale, isLocale, translations } from "./i18n.js";
import AutomationPanel from "./automations.jsx";
import Capabilities, { SkillOptions } from "./capabilities.jsx";
import { capabilityCopy } from "./capability-copy.js";
import { automationCopy } from "./automation-copy.js";
import { clientUUID } from "./client-uuid.js";
import MembersDialog, { memberCopy } from "./members.jsx";
import { ToolApproval, ToolApprovalHistory } from "./tool-approval.jsx";
import { ArtifactCards, ArtifactDialog } from "./artifacts.jsx";
import { defaultThinkingLevels, thinkingLevels } from "../src/agent-runtime/model-options.js";
import Projects, { projectCopy, useProjectDirectory } from "./projects.jsx";

const localeKey = "agent-workbench:locale";
const previewKey = "home-agent-workbench:v1";
const activeStatuses = ["queued", "running"];
const modelLabels = [
  ["deepseek", "DeepSeek Flash"],
  ["glm", "GLM-5.3-Flash"],
  ["qwen", "Qwen"],
];
const starterIcons = [ListTodo, CalendarDays, Mail];

function recentTime(value, locale, copy) {
  const date = new Date(value);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(date);
  today.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return copy.yesterday;
  return new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric" }).format(date);
}

function Sidebar({ chats, activeId, open, onClose, onNew, onSearch, onSelect, onAutomation, automation, onCapabilities, capabilities, importPreview, importing, locale, copy, workspaces, workspace, onWorkspace, onMembers, onProjects, projects }) {
  return (
    <>
      {open && <button className="nav-backdrop" aria-label={copy.closeNavigation} onClick={onClose} />}
      <aside className={"sidebar" + (open ? " is-open" : "")} aria-label={copy.navigation}>
        <div className="brand">
          <span className="brand-mark"><House size={19} strokeWidth={1.8} /></span>
          <span className="brand-name">{brandName}</span>
          <button type="button" className="icon-button close-nav" aria-label={copy.closeNavigation} onClick={onClose}><X size={19} /></button>
        </div>

        <button type="button" className="new-task" onClick={onNew}><Plus size={18} />{copy.newTask}</button>
        <button type="button" className="search-entry" onClick={onSearch}>
          <Search size={16} /><span>{copy.search}</span><kbd>⌘ K</kbd>
        </button>

        <nav className="feature-links" aria-label={copy.features}>
          <label className="section-label" htmlFor="workspace-picker">{copy.workspace}</label>
          <select id="workspace-picker" className="workspace-picker" value={workspace?.id ?? ""}
            disabled={importing || !workspace} onChange={(event) => onWorkspace(event.target.value)}>
            {!workspace && <option value="">{memberCopy[locale].noWorkspace}</option>}
            {workspaces.map((item) => <option key={item.id} value={item.id}>
              {item.personal ? memberCopy[locale].personal : item.name} · {memberCopy[locale][item.role]}
            </option>)}
          </select>
          {onMembers && <button type="button" className="feature-link" onClick={onMembers}>{memberCopy[locale].title}</button>}
          {onProjects && <button type="button" className="feature-link projects-entry" aria-current={projects ? "page" : undefined} onClick={onProjects}>
            <FolderOpen size={17} strokeWidth={1.7} /><span>{projectCopy[locale].title}</span>
          </button>}
          <button type="button" className="feature-link automation-entry" aria-current={automation ? "page" : undefined} onClick={onAutomation}>
            <CalendarDays size={17} strokeWidth={1.7} /><span>{copy.links[0]}</span>
          </button>
          <button type="button" className="feature-link" aria-current={capabilities ? "page" : undefined} onClick={onCapabilities}>
            <Sparkles size={17} strokeWidth={1.7} /><span>{capabilityCopy[locale].title}</span>
          </button>
          <button type="button" className="feature-link" disabled>
            <LibraryBig size={17} strokeWidth={1.7} /><span>{copy.links[2]}<small>{copy.pending}</small></span>
          </button>
        </nav>

        <section className="recents" aria-label={copy.recent}>
          <div className="section-label recents-label"><span>{copy.recent}</span><button type="button" className="icon-button" onClick={onSearch} aria-label={copy.findRecent} title={copy.findRecent}><Search size={15} /></button></div>
          {chats.length ? chats.map((chat) => (
            <button type="button" key={chat.id} className={"recent-item" + (chat.id === activeId ? " is-selected" : "")} aria-current={chat.id === activeId ? "page" : undefined} onClick={() => onSelect(chat.id)}>
              <MessageCircle size={15} strokeWidth={1.7} />
              <span title={chat.title}>{chat.title}</span>
              <time dateTime={chat.updatedAt}>{recentTime(chat.updatedAt, locale, copy)}</time>
            </button>
          )) : <p className="empty-recents">{copy.recentEmpty}</p>}
        </section>

        {importPreview && <button type="button" className="search-entry" disabled={importing} onClick={importPreview}>
          {copy.importPreview}
        </button>}
        <div className="workspace-label">
          <span className="workspace-icon"><House size={16} strokeWidth={1.75} /></span>
          <span><strong>{copy.localWorkspace}</strong><small>{copy.savedLocally}</small></span>
        </div>
      </aside>
    </>
  );
}

function SearchDialog({ onClose, onSelect, locale, copy, api }) {
  const dialog = useRef(null);
  const [query, setQuery] = useState("");
  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);
  const [matches, setMatches] = useState([]);
  const [problem, setProblem] = useState(false);
  const normalized = query.trim();
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api(`/api/workbench/chats?q=${encodeURIComponent(normalized)}`, { signal: controller.signal })
        .then((items) => { setMatches(items); setProblem(false); })
        .catch(() => { if (!controller.signal.aborted) setProblem(true); });
    }, 160);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, normalized]);
  return (
    <dialog ref={dialog} className="search-dialog" aria-label={copy.search} onCancel={onClose} onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="dialog-inner">
        <div className="dialog-field">
          <Search size={19} />
          <input autoFocus placeholder={copy.searchInput} aria-label={copy.searchInput} maxLength={200} value={query} onChange={(event) => setQuery(event.target.value)} />
          <button className="icon-button" type="button" onClick={onClose} aria-label={copy.closeSearch}><X size={19} /></button>
        </div>
        <div className="dialog-results">
          <p className="section-label">{normalized ? copy.searchResults : copy.recent}</p>
          {matches.length ? matches.map((chat) => (
            <button type="button" className="dialog-result" key={chat.id} onClick={() => onSelect(chat.id)}>
              <MessageCircle size={17} /><span>{chat.title}</span><time dateTime={chat.updatedAt}>{recentTime(chat.updatedAt, locale, copy)}</time><ChevronRight size={15} />
            </button>
          )) : <p className="dialog-empty">{problem ? copy.errors.unavailable : normalized ? copy.searchEmpty : copy.dialogEmpty}</p>}
        </div>
      </div>
    </dialog>
  );
}

function Composer({ draft, inputRef, generating, canStop, busy, model, models, onModel, thinkingLevel, onThinkingLevel, onDraft, onSend, onStop, copy, skills, skillVersionId, onSkill, skillCopy, projectSelection, chatProject, projectsCopy, onOpenProject }) {
  return (
    <form className="composer" onSubmit={onSend}>
      <textarea
        ref={inputRef} aria-label={copy.promptLabel} maxLength={12000} rows={2} value={draft}
        placeholder={copy.promptPlaceholder}
        onChange={(event) => onDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            if (!busy) event.currentTarget.form.requestSubmit();
          }
        }}
      />
      {(projectSelection || chatProject) && <div className="composer-context">
        {projectSelection && <label className="composer-project" title={projectSelection.selected?.name ?? projectsCopy.choose}>
          <FolderOpen size={15} aria-hidden="true" />
          <select aria-label={projectsCopy.choose} value={projectSelection.selected?.id ?? ""}
            disabled={busy || !projectSelection.items.length} onChange={(event) => projectSelection.choose(event.target.value)}>
            <option value="">{projectSelection.loading && !projectSelection.items.length ? projectsCopy.loading : projectsCopy.noProject}</option>
            {projectSelection.items.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>}
        {projectSelection?.error && <button type="button" className="composer-project" onClick={projectSelection.retry}>{projectsCopy.retry}</button>}
        {chatProject && <button type="button" className="composer-project" aria-label={`${projectsCopy.title} · ${chatProject.name}`}
          title={chatProject.name} onClick={onOpenProject}><FolderOpen size={15} /><span>{chatProject.name}</span><ChevronRight size={14} /></button>}
      </div>}
      <div className="composer-tools">
        <div className="composer-options">
          <label className="model-chip">
            <span aria-hidden="true" />
            <select value={model} onChange={(event) => onModel(event.target.value)} aria-label={copy.model} disabled={busy}>
              {models.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <label className="model-chip thinking-chip" title={copy.thinkingLevel}>
            <Brain size={13} aria-hidden="true" />
            <select value={thinkingLevel} aria-label={copy.thinkingLevel} disabled={busy}
              onChange={(event) => onThinkingLevel(event.target.value)}>
              {thinkingLevels[model].map((level) => <option value={level} key={level}>{copy.thinkingLevels[level]}</option>)}
            </select>
          </label>
          {skills.some(({ enabled }) => enabled) && <label className="model-chip composer-skill">
            <select value={skillVersionId} aria-label={skillCopy.selectSkill} disabled={busy}
              onChange={(event) => onSkill(event.target.value)}><SkillOptions skills={skills} copy={skillCopy} /></select>
          </label>}
        </div>
        <div className="composer-actions">
          <span className="keyboard-hint">{copy.submitHint}</span>
          {generating ? <button className="send-button stop-button" type="button" disabled={!canStop} aria-label={copy.stop} title={copy.stop} onClick={onStop}><Square size={15} fill="currentColor" /></button>
            : <button className="send-button" type="submit" aria-label={copy.send} title={copy.send} disabled={busy || !draft.trim()}><ArrowUp size={19} strokeWidth={2} /></button>}
        </div>
      </div>
    </form>
  );
}

async function requestApi(url, { data, ...options } = {}) {
  const response = await fetch(url, data === undefined ? options : {
    ...options,
    method: options.method ?? "POST",
    headers: { ...options.headers, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error || `http${response.status}`);
  return body;
}

function statusLabel(copy, error) {
  return Object.hasOwn(copy.errors, error) ? copy.errors[error] : copy.errors.sendFailed;
}

function FilesDialog({ copy, onClose, api, workspaceId }) {
  const dialog = useRef(null);
  const [files, setFiles] = useState([]);
  const [notice, setNotice] = useState(null);
  const [uploading, setUploading] = useState(false);
  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    const controller = new AbortController();
    api("/api/workbench/files", { signal: controller.signal }).then(setFiles).catch(() => {
      if (!controller.signal.aborted) setNotice("unavailable");
    });
    return () => { element.close(); controller.abort(); };
  }, []);

  async function upload(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setNotice(null);
    if (file.size > 65536) {
      setNotice("fileTooLarge");
      return;
    }
    if (files.includes(file.name) && !window.confirm(copy.replaceFile)) return;
    setUploading(true);
    try {
      await api("/api/workbench/files", { data: { name: file.name, content: await file.text() } });
      setFiles(await api("/api/workbench/files"));
    } catch (error) {
      setNotice(error.message);
    } finally {
      setUploading(false);
    }
  }

  return (
    <dialog ref={dialog} className="search-dialog" aria-label={copy.files} onCancel={onClose}>
      <div className="dialog-inner">
        <div className="dialog-field">
          <FolderOpen size={19} /><strong>{copy.files}</strong>
          <button type="button" className="icon-button dialog-close" aria-label={copy.closeFiles} onClick={onClose}><X size={19} /></button>
        </div>
        <div className="dialog-results">
          <label className="file-picker">{copy.uploadFile}
            <input aria-label={copy.uploadFile} type="file" accept=".txt,.md,.csv,.json" onChange={upload} disabled={uploading} />
          </label>
          <p className="dialog-empty">{copy.fileLimit}</p>
          {files.length ? <ul className="file-list">{files.map((name) => (
            <li key={name}><a href={`/api/workbench/files?name=${encodeURIComponent(name)}&workspace=${workspaceId}`} download>{name}</a></li>
          ))}</ul> : <p className="dialog-empty">{copy.noFiles}</p>}
          {notice && <p role="status" className="chat-notice">{statusLabel(copy, notice)}</p>}
        </div>
      </div>
    </dialog>
  );
}

function LanguageToggle({ copy, onToggle }) {
  return <button type="button" className="language-toggle" aria-label={copy.switchLabel} title={copy.switchLabel} onClick={onToggle}>
    <Languages size={16} /><span>{copy.switchText}</span>
  </button>;
}

function SignIn({ copy, onToggle, onSignIn }) {
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  async function signIn(event) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setNotice("");
    try {
      await requestApi("/api/auth/sign-in/email", { data });
      await onSignIn();
    } catch {
      setNotice(copy.signInError);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="sign-in">
      <div className="sign-in-language"><LanguageToggle copy={copy} onToggle={onToggle} /></div>
      <form className="sign-in-form" onSubmit={signIn}>
        <span className="welcome-icon" aria-hidden="true"><House size={27} /><span /></span>
        <h1>{brandName}</h1>
        <label>{copy.email}<input name="email" type="email" autoComplete="username" required /></label>
        <label>{copy.password}<input name="password" type="password" autoComplete="current-password" required /></label>
        <button type="submit" className="new-task" disabled={busy}>{copy.signIn}</button>
        {notice && <p role="status" className="chat-notice">{notice}</p>}
      </form>
    </main>
  );
}

function storeSelectedChat(id) {
  const url = new URL(location.href);
  if (id) url.searchParams.set("chat", id);
  else url.searchParams.delete("chat");
  history.replaceState(null, "", url);
}

function SourceLink({ href, children }) {
  try {
    const target = new URL(href);
    if (["http:", "https:"].includes(target.protocol) && !target.username && !target.password) {
      return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
    }
  } catch {
    // Model-generated relative paths must stay plain text.
  }
  return children;
}

const markdownComponents = { a: SourceLink, img: ({ alt }) => alt };

function ThinkingPanel({ run, active, copy }) {
  const live = active && !run.answer.trim();
  const [choice, setChoice] = useState(null);
  const open = choice?.live === live ? choice.open : live;
  const content = useRef(null);
  const follow = useRef(true);
  const id = `thinking-${run.id}`;

  useEffect(() => {
    const element = content.current;
    if (live && open && follow.current) element.scrollTop = element.scrollHeight;
  }, [run.thinking, live, open]);

  return (
    <div className="thinking-panel">
      <button type="button" className="thinking-toggle" aria-expanded={open} aria-controls={id}
        onClick={() => {
          if (!live && !open) content.current.scrollTop = 0;
          setChoice({ live, open: !open });
        }}>
        {live && <span className="thinking-indicator" aria-hidden="true" />}
        {live ? copy.thinkingNow : copy.thinking}
        <ChevronRight size={14} aria-hidden="true" />
      </button>
      <div id={id} className="thinking-body" ref={content} hidden={!open} tabIndex={open ? 0 : undefined} onScroll={(event) => {
        const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
        follow.current = scrollHeight - scrollTop - clientHeight < 24;
      }}>{run.thinking}</div>
    </div>
  );
}

function TurnUsage({ usage, locale, copy }) {
  const number = new Intl.NumberFormat(locale);
  const seconds = new Intl.NumberFormat(locale, { style: "unit", unit: "second", maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const cacheHit = usage.cacheRead != null && usage.input > 0
    ? copy.cacheHit(percent.format(usage.cacheRead / usage.input))
    : copy.cacheUnavailable;
  return (
    <ul className="turn-usage" role="list" aria-label={copy.turnUsage}>
      {usage.totalTokens ? (
        <>
          <li>{copy.totalTokens(number.format(usage.totalTokens))}</li>
          <li>{copy.tokenBreakdown(number.format(usage.input), number.format(usage.output))}</li>
          {usage.reasoning > 0 && <li>{copy.reasoningTokens(number.format(usage.reasoning))}</li>}
          <li>{cacheHit}</li>
          {usage.partial && <li>{copy.usagePartial}</li>}
        </>
      ) : <li>{copy.usageUnavailable}</li>}
      <li>{seconds.format(usage.durationMs / 1000)}</li>
    </ul>
  );
}

export default function Workbench({ configuredModels = [], chatSandbox = false }) {
  const configured = [...new Set(configuredModels)].flatMap((id) => modelLabels.filter(([name]) => id === name));
  const models = configured.length ? configured : modelLabels;
  const defaultModel = configured.at(0)?.[0] ?? "qwen";
  const [locale, setLocale] = useState(defaultLocale);
  const [account, setAccount] = useState(undefined);
  const [workspaces, setWorkspaces] = useState([]);
  const [workspaceId, setWorkspaceId] = useState(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const workspace = workspaces.find(({ id }) => id === workspaceId);
  const canManage = workspace?.role === "owner" || workspace?.role === "admin";
  const api = useCallback((url, options) => {
    if (!workspaceId) return Promise.reject(new Error("notFound"));
    return requestApi(url, { ...options, headers: { ...options?.headers, "x-workbench-workspace": workspaceId } });
  }, [workspaceId]);
  const [chats, setChats] = useState([]);
  const [current, setCurrent] = useState(null);
  const [activeId, setActiveId] = useState(null);
  const [model, setModel] = useState(defaultModel);
  const [thinkingByModel, setThinkingByModel] = useState(defaultThinkingLevels);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [automationOpen, setAutomationOpen] = useState(false);
  const [capabilitiesOpen, setCapabilitiesOpen] = useState(false);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [newProject, setNewProject] = useState(null);
  const projectDirectory = useProjectDirectory(api, account && chatSandbox ? workspaceId : null);
  const [capabilities, setCapabilities] = useState(null);
  const [skillVersionId, setSkillVersionId] = useState("");
  const [artifactId, setArtifactId] = useState(null);
  const [notice, setNotice] = useState(null);
  const [revision, setRevision] = useState(0);
  const [hasPreview, setHasPreview] = useState(false);
  const [importing, setImporting] = useState(false);
  const inputRef = useRef(null);
  const bottomRef = useRef(null);
  const followChat = useRef(true);
  const selection = useRef(0);
  const copy = translations[locale];
  const skillCopy = capabilityCopy[locale];
  const activeRun = current?.runs.find(({ status }) => activeStatuses.includes(status));

  async function loadAccount() {
    const session = await requestApi("/api/auth/get-session");
    if (session?.user) {
      const available = await requestApi("/api/workspaces");
      const params = new URL(location.href).searchParams;
      const requested = params.get("workspace");
      const chatId = params.get("chat");
      let chosen = available.find(({ id }) => id === requested);
      if (!requested && chatId) {
        try {
          const chat = await requestApi(`/api/workbench/chats/${encodeURIComponent(chatId)}`);
          chosen = available.find(({ id }) => id === chat.workspaceId);
        } catch {}
      }
      setWorkspaces(available);
      setWorkspaceId(chosen?.id ?? available[0]?.id ?? null);
      setActiveId(requested && !chosen ? null : chatId);
      setArtifactId(params.get("artifact"));
    }
    setAccount(session?.user ?? null);
  }

  async function refreshWorkspaces() {
    const available = await requestApi("/api/workspaces");
    setWorkspaces(available);
  }

  useEffect(() => {
    try {
      const saved = localStorage.getItem(localeKey) || JSON.parse(localStorage.getItem(previewKey))?.locale;
      if (isLocale(saved)) setLocale(saved);
    } catch {
      // The workspace is usable when browser storage is disabled.
    }
    loadAccount().catch(() => { setAccount(null); setNotice("unavailable"); });
  }, []);

  async function loadCapabilities(signal) {
    const data = await api("/api/capabilities", { signal });
    if (signal?.aborted) return;
    setCapabilities(data);
    setSkillVersionId((id) => data.skills.some((skill) => skill.id === id && skill.enabled) ? id : "");
  }

  useEffect(() => {
    if (!account || !workspace) {
      setCapabilities(null);
      setCapabilitiesOpen(false);
      setSkillVersionId("");
      return;
    }
    const controller = new AbortController();
    loadCapabilities(controller.signal).catch(() => {
      if (!controller.signal.aborted && capabilitiesOpen) setNotice("capabilityError");
    });
    return () => controller.abort();
  }, [account, workspaceId, automationOpen, capabilitiesOpen]);

  function toggleLanguage() {
    const chosen = locale === defaultLocale ? "en" : defaultLocale;
    setLocale(chosen);
    try { localStorage.setItem(localeKey, chosen); } catch {}
  }

  useEffect(() => { document.documentElement.lang = locale; }, [locale]);

  useEffect(() => {
    if (!account) return;
    try {
      const preview = JSON.parse(localStorage.getItem(previewKey));
      setHasPreview(Boolean(preview?.chats?.length && !localStorage.getItem(`${previewKey}:imported:${account.id}`)));
    } catch {
      setHasPreview(false);
    }
  }, [account]);

  useEffect(() => {
    if (!account) return;
    function keyboard(event) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen(true);
      }
      if (event.key === "Escape") setNavOpen(false);
    }
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, [account]);

  useEffect(() => {
    if (!account || !workspace) return;
    const controller = new AbortController();
    api("/api/workbench/chats", { signal: controller.signal }).then((items) => { if (!controller.signal.aborted) setChats(items); }).catch((error) => {
      if (controller.signal.aborted) return;
      if (error.message === "signedOut") setAccount(null);
      else setNotice(error.message);
    });
    return () => controller.abort();
  }, [account, workspaceId, revision]);

  useEffect(() => {
    if (!account || !workspace || !activeId) return;
    const controller = new AbortController();
    api(`/api/workbench/chats/${encodeURIComponent(activeId)}`, { signal: controller.signal })
      .then((chat) => {
        if (controller.signal.aborted) return;
        setCurrent((visible) => {
          if (visible?.id !== chat.id) return chat;
          const known = new Map(visible.runs.map((run) => [run.id, run]));
          return { ...chat, runs: chat.runs.map((run) => (known.get(run.id)?.seq > run.seq ? known.get(run.id) : run)) };
        });
        const { model: savedModel, thinkingLevel: savedLevel } = chat.runs.at(-1) ?? {};
        setModel(models.some(([id]) => id === savedModel) ? savedModel : defaultModel);
        if (thinkingLevels[savedModel]?.includes(savedLevel)) {
          setThinkingByModel((levels) => ({ ...levels, [savedModel]: savedLevel }));
        }
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setNotice(error.message);
        if (error.message === "signedOut") setAccount(null);
        else if (error.message === "notFound") { storeSelectedChat(null); setActiveId(null); }
      });
    return () => controller.abort();
  }, [account, workspaceId, activeId]);

  useEffect(() => {
    if (!activeRun) return;
    const { id } = activeRun;
    let cursor = activeRun.seq;
    let connection;
    let reconnect;
    let closed = false;
    const connect = () => {
      connection = new EventSource(`/api/workbench/runs/${id}/events?after=${cursor}&workspace=${workspaceId}`);
      connection.onmessage = (message) => {
        const seq = Number(message.lastEventId);
        if (seq <= cursor) return;
        cursor = seq;
        const event = JSON.parse(message.data);
        setCurrent((chat) => chat ? {
          ...chat,
          runs: chat.runs.map((run) => {
            if (run.id !== id || seq <= run.seq) return run;
            const reviewed = event.approvalOutcome && run.approval?.id === event.approvalId ? run.approval : null;
            const approvalRecords = run.approvalRecords ?? [];
            return { ...run, seq, answer: (event.resetOutput?.answer ?? run.answer) + (event.delta ?? ""),
              thinking: (event.resetOutput?.thinking ?? run.thinking ?? "") + (event.thinkingDelta ?? ""),
              status: event.status || run.status,
              approvalDecision: event.approval !== undefined ? null : event.approvalDecision ?? run.approvalDecision,
              approval: event.approval === undefined ? run.approval : event.approval,
              approvalRecords: reviewed ? [...approvalRecords, { id: reviewed.id, tool: reviewed.tool,
                target: reviewed.args.name ?? reviewed.args.command, outcome: event.approvalOutcome }] : approvalRecords,
              error: event.error, sandboxState: event.sandboxState ?? run.sandboxState,
              artifacts: event.artifacts ?? run.artifacts, usage: event.usage ?? run.usage };
          }),
        } : chat);
        if (event.status && !activeStatuses.includes(event.status)) {
          closed = true;
          connection.close();
          setRevision((value) => value + 1);
        }
      };
      connection.onerror = () => {
        if (!closed && connection.readyState === EventSource.CLOSED) {
          reconnect = setTimeout(connect, 1200);
        }
      };
    };
    connect();
    return () => { closed = true; clearTimeout(reconnect); connection?.close(); };
  }, [activeRun?.id, workspaceId]);

  useEffect(() => {
    if (followChat.current) bottomRef.current?.scrollIntoView({ block: "end" });
  }, [current]);

  function selectWorkspace(id) {
    if (id === workspaceId || !workspaces.some((item) => item.id === id)) return;
    selectChat(null);
    setChats([]);
    setDraft("");
    setCapabilities(null);
    setFilesOpen(false);
    setMembersOpen(false);
    closeArtifact();
    setWorkspaceId(id);
    const url = new URL(location.href);
    url.searchParams.set("workspace", id);
    history.replaceState(null, "", url);
  }

  function selectChat(id) {
    selection.current += 1;
    followChat.current = true;
    setAutomationOpen(false);
    setCapabilitiesOpen(false);
    setProjectsOpen(false);
    setNewProject(null);
    setSkillVersionId("");
    if (id !== activeId) setCurrent(null);
    setActiveId(id);
    storeSelectedChat(id);
    setNotice(null);
    setNavOpen(false);
    setSearchOpen(false);
  }

  function startNew(project = null) {
    selectChat(null);
    setNewProject(project);
    setDraft("");
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  async function send(event) {
    event.preventDefault();
    const prompt = draft.trim();
    if (!account || !workspace || !prompt || sending || activeRun || (activeId && !current)) return;
    setSending(true);
    setNotice(null);
    const selectionAtSend = selection.current;
    try {
      const id = activeId ?? clientUUID();
      const runId = clientUUID();
      await api("/api/chat", { data: {
        id, runId, model, prompt, locale, skillVersionId: skillVersionId || null, thinkingLevel: thinkingByModel[model],
        projectId: !activeId ? newProject?.id : undefined,
      } });
      if (selection.current === selectionAtSend) {
        if (!activeId) {
          setActiveId(id);
          storeSelectedChat(id);
          setNewProject(null);
        }
        followChat.current = true;
        setDraft("");
        if (activeId) {
          const chat = await api(`/api/workbench/chats/${id}`);
          if (selection.current === selectionAtSend) setCurrent(chat);
        }
      }
      setRevision((value) => value + 1);
    } catch (error) {
      if (selection.current === selectionAtSend) setNotice(error.message);
      if (error.message === "signedOut") setAccount(null);
    } finally {
      setSending(false);
    }
  }

  function showAutomation() {
    setProjectsOpen(false);
    setAutomationOpen(true);
    setCapabilitiesOpen(false);
    setNavOpen(false);
    setNotice(null);
  }

  function showCapabilities() {
    setProjectsOpen(false);
    setAutomationOpen(false);
    setCapabilitiesOpen(true);
    setNavOpen(false);
    setNotice(null);
  }

  function showProjects() {
    setAutomationOpen(false);
    setCapabilitiesOpen(false);
    setProjectsOpen(true);
    setNavOpen(false);
    setNotice(null);
  }

  function closeArtifact() {
    setArtifactId(null);
    const url = new URL(location.href);
    if (url.searchParams.has("artifact")) {
      url.searchParams.delete("artifact");
      history.replaceState(null, "", url);
    }
  }

  async function importPreview() {
    setImporting(true);
    setNotice(null);
    try {
      const preview = JSON.parse(localStorage.getItem(previewKey));
      for (const chat of preview.chats) {
        if (chat?.messages?.some(({ role, text }) => role === "user" && text)) {
          await api("/api/workbench/chats/import", { data: chat });
        }
      }
      localStorage.setItem(`${previewKey}:imported:${account.id}`, "1");
      setHasPreview(false);
    } catch {
      setNotice("importFailed");
    } finally {
      setRevision((value) => value + 1);
      setImporting(false);
    }
  }

  async function stop() {
    if (!activeRun?.canCancel) return;
    await api(`/api/workbench/runs/${activeRun.id}/cancel`, { data: {} }).catch((error) => setNotice(error.message));
  }

  async function signOut() {
    try {
      await requestApi("/api/auth/sign-out", { data: {} });
      selectChat(null);
      setAccount(null);
      setWorkspaceId(null);
      setWorkspaces([]);
      setMembersOpen(false);
      closeArtifact();
      setChats([]);
      setDraft("");
    } catch (error) {
      setNotice(error.message);
    }
  }

  if (account === undefined) return <main className="sign-in" aria-busy="true">{brandName}</main>;
  if (!account) return <SignIn copy={copy} onToggle={toggleLanguage} onSignIn={loadAccount} />;

  const projectsCopy = projectCopy[locale];
  const chatProject = chatSandbox && current?.projectId && projectDirectory.items.find(({ id }) => id === current.projectId);
  const projectSelection = chatSandbox && !activeId && {
    ...projectDirectory, selected: newProject,
    choose: (id) => setNewProject(projectDirectory.items.find((item) => item.id === id) ?? null),
  };
  const composer = <Composer draft={draft} inputRef={inputRef} generating={Boolean(activeRun)} canStop={activeRun?.canCancel}
    projectSelection={projectSelection} chatProject={chatProject} projectsCopy={projectsCopy} onOpenProject={showProjects}
    busy={!workspace || sending || Boolean(activeRun) || Boolean(activeId && !current)} model={model} models={models} onModel={setModel}
    thinkingLevel={thinkingByModel[model]} onThinkingLevel={(level) => setThinkingByModel((levels) => ({ ...levels, [model]: level }))}
    onDraft={setDraft} onSend={send} onStop={stop} copy={copy} skills={capabilities?.skills ?? []}
    skillVersionId={skillVersionId} onSkill={setSkillVersionId} skillCopy={skillCopy} />;

  return (
    <div className="workbench">
      <Sidebar chats={chats} activeId={automationOpen || capabilitiesOpen || projectsOpen ? null : activeId} automation={automationOpen} capabilities={capabilitiesOpen} open={navOpen} onClose={() => setNavOpen(false)}
        onNew={() => startNew()} onSearch={() => setSearchOpen(true)} onSelect={selectChat} onAutomation={() => showAutomation()} onCapabilities={showCapabilities} locale={locale} copy={copy}
        importPreview={hasPreview && workspace?.personal && workspace.role === "owner" ? importPreview : null} importing={importing}
        workspace={workspace} workspaces={workspaces} onWorkspace={selectWorkspace}
        projects={projectsOpen} onProjects={chatSandbox ? showProjects : null}
        onMembers={canManage ? () => { setMembersOpen(true); setNavOpen(false); } : null} />
      <main className="main-panel">
        <header className="topbar">
          <button type="button" className="icon-button open-nav" aria-label={copy.openNavigation} aria-expanded={navOpen} onClick={() => setNavOpen(true)}><Menu size={21} /></button>
          <div className="crumb"><span>{copy.workspace}</span><ChevronRight size={14} /><strong>{projectsOpen ? projectCopy[locale].title : automationOpen ? automationCopy[locale].title : capabilitiesOpen ? skillCopy.title : current?.title ?? newProject?.name ?? copy.newTaskTitle}</strong></div>
          <button type="button" className="icon-button" aria-label={copy.files} title={copy.files} disabled={!workspace} onClick={() => setFilesOpen(true)}><FolderOpen size={18} /></button>
          <LanguageToggle copy={copy} onToggle={toggleLanguage} />
          <button type="button" className="icon-button" aria-label={copy.signOut} title={copy.signOut} onClick={signOut}><LogOut size={18} /></button>
        </header>
        {notice && <p role="status" className="storage-notice">{notice === "capabilityError" ? skillCopy.capabilityError : skillCopy.errors[notice] || statusLabel(copy, notice)}</p>}
        {!workspace ? <p role="status" className="storage-notice">{memberCopy[locale].noWorkspace}</p>
          : projectsOpen ? <Projects key={workspaceId} api={api} locale={locale} directory={projectDirectory}
            currentChat={current} projectId={current?.projectId ?? newProject?.id}
            onChat={selectChat} onArtifact={setArtifactId} onNew={startNew} />
          : capabilitiesOpen ? <Capabilities canManage={canManage} api={api} locale={locale} capabilities={capabilities} reload={loadCapabilities} /> : automationOpen ? (
          <AutomationPanel canManage={canManage} api={api} locale={locale} models={models}
            onPreviewArtifact={setArtifactId} capabilities={capabilities} />
        ) : current ? (
          <div className="chat-view">
            <div className="messages" aria-label={copy.chatContent} onScroll={(event) => {
              const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
              followChat.current = scrollHeight - scrollTop - clientHeight < 80;
            }}>
              <div className="message-column">
                {current.runs.map((run) => (
                  <div className="chat-turn" key={run.id}>
                    <div className="user-turn"><p>{run.prompt}</p></div>
                    {(run.answer || run.thinking || run.usage || run.artifacts?.length > 0 || activeStatuses.includes(run.status)) && (
                      <div className="assistant-turn">
                        <span className="assistant-mark"><Sparkles size={16} strokeWidth={1.8} /></span>
                        <div className="assistant-content">
                          {run.thinking && <ThinkingPanel run={run} active={activeStatuses.includes(run.status)} copy={copy} />}
                          {run.answer && <div className="assistant-answer"><ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>{run.answer}</ReactMarkdown></div>}
                          {!run.approval && !run.answer && !run.thinking && activeStatuses.includes(run.status) && <span className="generating-label" role="status">{copy.generating}</span>}
                          {run.artifacts?.length > 0 && <ArtifactCards artifacts={run.artifacts} locale={locale} onPreview={setArtifactId} />}
                          {run.usage && <TurnUsage usage={run.usage} locale={locale} copy={copy} />}
                        </div>
                      </div>
                    )}
                    <ToolApprovalHistory records={run.approvalRecords ?? []} locale={locale} />
                    {run.approval && activeStatuses.includes(run.status) && <ToolApproval key={run.approval.id}
                      approval={run.approval} decision={run.approvalDecision} canDecide={run.canDecide} locale={locale}
                      workspaceName={workspace.personal ? memberCopy[locale].personal : workspace.name}
                      decide={(id, decision) => api(`/api/workbench/runs/${run.id}/approval`, { data: { id, decision } })} />}
                    {activeStatuses.includes(run.status) && ["queued", "limited"].includes(run.sandboxState) &&
                      <p className="chat-notice" role="status">{statusLabel(copy, run.sandboxState === "queued" ? "chatSandboxQueued" : "chatSandboxQuotaExceeded")}</p>}
                    {run.error && <p className="chat-notice" role="status">{skillCopy.errors[run.error] || statusLabel(copy, run.error)}</p>}
                  </div>
                ))}
                <div ref={bottomRef} />
              </div>
            </div>
            <div className="chat-compose">{composer}</div>
          </div>
        ) : activeId ? <p className="storage-notice" role="status">{copy.loadingChat}</p> : (
          <div className="start-view">
            <section className="welcome" aria-labelledby="welcome-title">
              <div className="welcome-copy">
                <span className="welcome-icon" aria-hidden="true"><House size={27} strokeWidth={1.65} /><span /></span>
                <h1 id="welcome-title">{copy.welcome}</h1>
                <p>{copy.introduction}</p>
              </div>
              {composer}
              <div className="starters" aria-label={copy.quickTasks}>
                {copy.starters.map(({ title, detail, prompt }, index) => {
                  const Icon = starterIcons[index];
                  return (
                    <button type="button" className="starter" key={title} onClick={() => { setDraft(prompt); inputRef.current?.focus(); }}>
                      <span className="starter-icon"><Icon size={17} strokeWidth={1.75} /></span>
                      <span className="starter-copy"><strong>{title}</strong><small>{detail}</small></span>
                      <ArrowDownRight className="starter-arrow" size={15} strokeWidth={1.7} />
                    </button>
                  );
                })}
              </div>
            </section>
          </div>
        )}
      </main>
      {searchOpen && workspace && <SearchDialog api={api} onClose={() => setSearchOpen(false)} onSelect={selectChat} locale={locale} copy={copy} />}
      {filesOpen && workspace && <FilesDialog workspaceId={workspaceId} api={api} copy={copy} onClose={() => setFilesOpen(false)} />}
      {membersOpen && canManage && <MembersDialog api={api} role={workspace.role} locale={locale}
        onChange={refreshWorkspaces} onClose={() => setMembersOpen(false)} />}
      {artifactId && <ArtifactDialog key={artifactId} id={artifactId} locale={locale} api={requestApi}
        onClose={closeArtifact} markdownComponents={markdownComponents} />}
    </div>
  );
}
