"use client";

import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowDownRight, ArrowUp, Bell, Brain, CalendarDays, ChevronRight, FolderOpen, House, Languages, LibraryBig, ListTodo, LogOut,
  Mail, Menu, MessageCircle, PanelRightOpen, Plus, Search, ShieldCheck, Sparkles, Square, X,
} from "lucide-react";
import { brandName, defaultLocale, isLocale, translations } from "./i18n.js";
import AutomationPanel from "./automations.jsx";
import Capabilities, { skillOptions } from "./capabilities.jsx";
import ComposerLocation from "./composer-location.jsx";
import WorkbenchPicker from "./workbench-picker.jsx";
import { capabilityCopy } from "./capability-copy.js";
import { automationCopy } from "./automation-copy.js";
import { clientUUID } from "./client-uuid.js";
import { ChatImages, ImagePreview } from "./chat-images.jsx";
import { chatImageTypes, imageFileName, maxChatImageBytes, maxChatImages, maxChatImageTotalBytes } from "../src/workbench/chat/image-limits.js";
import { ToolApproval, ToolApprovalHistory } from "./tool-approval.jsx";
import { ArtifactCards } from "./artifacts.jsx";
import { AddArtifact, AttachedArtifacts, executionCopy, ProjectFilesDrawer } from "./project-files-drawer.jsx";
import { defaultThinkingLevels, thinkingLevels } from "../src/agent-runtime/model-options.js";
import { approvalModes, defaultApprovalMode } from "../src/workbench/chat/approval-modes.js";
import Projects, { projectCopy, useProjectDirectory } from "./projects.jsx";
import Notifications, { notificationCopy } from "./notifications.jsx";

const localeKey = "agent-workbench:locale";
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

function Sidebar({ chats, activeId, open, onClose, onNew, onSearch, onSelect, onAutomation, automation, onCapabilities,
  capabilities, locale, copy, onProjects, projects, notifications, onNotifications }) {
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
          {onProjects && <button type="button" className="feature-link projects-entry" aria-current={projects ? "page" : undefined} onClick={onProjects}>
            <FolderOpen size={17} strokeWidth={1.7} /><span>{projectCopy[locale].title}</span>
          </button>}
          <button type="button" className="feature-link automation-entry" aria-current={automation ? "page" : undefined} onClick={onAutomation}>
            <CalendarDays size={17} strokeWidth={1.7} /><span>{copy.links[0]}</span>
          </button>
          <button type="button" className="feature-link" aria-current={capabilities ? "page" : undefined} onClick={onCapabilities}>
            <Sparkles size={17} strokeWidth={1.7} /><span>{capabilityCopy[locale].title}</span>
          </button>
          <button type="button" className="feature-link" aria-current={notifications ? "page" : undefined} onClick={onNotifications}>
            <Bell size={17} strokeWidth={1.7} /><span>{notificationCopy[locale].title}</span>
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

function MemoryRefs({ refs, projectId, locale }) {
  const [entries, setEntries] = useState([]);
  const zh = locale === "zh-CN";
  return <details className="turn-detail" onToggle={async (event) => {
    if (!event.currentTarget.open) { setEntries([]); return; }
    const url = "/api/capabilities/memory";
    const groups = await Promise.all([requestApi(url), ...(projectId ? [requestApi(url + "?projectId=" + projectId)] : [])]).catch(() => []);
    setEntries(groups.flat());
  }}>
    <summary>{zh ? "本轮注入的记忆" : "Memories in context"} · {refs.length}</summary>
    {refs.map((ref) => {
      const item = entries.find((m) => m.id === ref.id && m.revision === ref.revision);
      return <p key={ref.id}>{ref.scope === "project" ? (zh ? "项目" : "Project") : (zh ? "个人" : "Personal")}
        {" · "}{item?.title ?? (zh ? "原版本不可用" : "Version unavailable")} · v{ref.revision}
        {item && <small> · {item.summary || item.content}</small>}</p>;
    })}
  </details>;
}

function Composer({ temporary, onTemporary, locale, draft, inputRef, generating, busy, model, models, modelReady, onModel, thinkingLevel, onThinkingLevel,
  approvalMode, onApprovalMode, onDraft, onSend, onStop, copy, skills, skillVersionId, onSkill, skillCopy,
  locationControl, artifactControls,
  images, onImages, onRemoveImage, imageModelReady, visionModel, hasHistoricalImages }) {
  const imagePicker = useRef(null);
  const options = skillOptions(skills, skillCopy);
  const skillPicker = options.length > 1 ? {
    label: skillCopy.chooseSkill, options, value: skillVersionId, onChange: onSkill,
  } : null;
  const selectedSkill = skillVersionId && options.find((item) => item.value === skillVersionId);
  const needsVisionModel = images.length > 0 && !imageModelReady;
  const historicalImageNotice = !imageModelReady && modelReady && hasHistoricalImages;
  return (
    <form className="composer" onSubmit={onSend}>
      <input ref={imagePicker} type="file" accept={chatImageTypes.join(",")} multiple hidden aria-label={copy.uploadImages}
        onChange={(event) => {
          onImages(Array.from(event.currentTarget.files));
          event.currentTarget.value = "";
        }} />
      <ChatImages images={images} copy={copy} onRemove={onRemoveImage} disabled={busy} />
      {selectedSkill && <div className="attached-artifacts">
        <button type="button" className="artifact-chip" aria-label={skillCopy.automatic} title={skillCopy.automatic}
          onClick={() => onSkill("")} disabled={busy}>
          <Sparkles size={14} /><span>{selectedSkill.label}</span><X size={13} />
        </button>
      </div>}
      <AttachedArtifacts {...artifactControls} />
      <textarea
        ref={inputRef} aria-label={copy.promptLabel} maxLength={12000} rows={2} value={draft}
        placeholder={copy.promptPlaceholder}
        readOnly={busy && !generating} onChange={(event) => onDraft(event.target.value)}
        onPaste={(event) => {
          const files = Array.from(event.clipboardData?.items ?? [])
            .filter(({ kind, type }) => kind === "file" && type.startsWith("image/"))
            .map((item) => item.getAsFile()).filter(Boolean);
          if (!files.length) return;
          event.preventDefault();
          if (!busy) onImages(files);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            if (!busy) event.currentTarget.form.requestSubmit();
          }
        }}
      />
      {(needsVisionModel || historicalImageNotice) && <div className="image-model-notice" role="status">
        <span>{needsVisionModel ? (visionModel ? copy.errors.imageModelRequired : copy.noImageModel)
          : copy.historicalImageModel}</span>
        {visionModel && <button type="button" onClick={() => onModel(visionModel[0])} disabled={busy}>
          {copy.switchToImageModel(visionModel[1])}
        </button>}
      </div>}
      <div className="composer-tools">
        <div className="composer-context">
          <AddArtifact compact {...artifactControls} skillPicker={skillPicker} onImages={() => imagePicker.current.click()} />
          {locationControl}
          {(onTemporary || temporary) && <button type="button" className="automation-button" disabled={!onTemporary || busy}
            title={locale === "zh-CN" ? "不读写记忆，聊天记录仍保存" : "No memory access. Chat history is still saved."}
            aria-pressed={temporary} onClick={() => onTemporary(!temporary)}>
            {locale === "zh-CN" ? (temporary ? "临时会话 ✓" : "临时会话") : (temporary ? "Temporary ✓" : "Temporary")}
          </button>}
        </div>
        <div className="composer-actions">
          <WorkbenchPicker allowReselect label={copy.model} value={model} icon={<i className="composer-model-indicator" aria-hidden="true" />}
            options={models.length ? models.map(([id, name, configured, imageInput]) => ({ value: id, label: name,
              detail: !configured ? copy.modelNotConfigured : imageInput ? copy.imageModel : images.length ? copy.textModel : undefined,
              disabled: !configured })) :
              [{ value: model, label: copy.modelNotConfigured, disabled: true }]} onChange={onModel} disabled={busy} />
          <WorkbenchPicker compactLabel label={copy.thinkingLevel} value={thinkingLevel} icon={<Brain size={14} aria-hidden="true" />}
            options={thinkingLevels[model].map((level) => ({ value: level, label: copy.thinkingLevels[level] }))}
            onChange={onThinkingLevel} disabled={busy} />
          <WorkbenchPicker label={copy.approvalMode} value={approvalMode} icon={<ShieldCheck size={14} aria-hidden="true" />}
            options={approvalModes.map((mode) => ({ value: mode, label: copy.approvalModes[mode], detail: copy.approvalModeDescription[mode] }))}
            onChange={onApprovalMode} disabled={busy} accented={approvalMode === "auto"} />
          {generating ? <button className="send-button stop-button" type="button" aria-label={copy.stop} title={copy.stop} onClick={onStop}><Square size={15} fill="currentColor" /></button>
            : <button className="send-button" type="submit" aria-label={copy.send} title={modelReady ? copy.send : copy.modelNotConfigured} disabled={busy || (!draft.trim() && !images.length) || !modelReady || needsVisionModel}><ArrowUp size={19} strokeWidth={2} /></button>}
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

const workspaceFileUrl = (name) => "/api/workbench/files?name=" + encodeURIComponent(name);

function FilesDialog({ copy, onClose, api, onUse, disabled }) {
  const [preview, setPreview] = useState(null);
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
    if (files.includes(file.name) && !window.confirm(copy.replaceFile)) return;
    setUploading(true);
    try {
      await api(workspaceFileUrl(file.name), {
        method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file,
      });
      setFiles(await api("/api/workbench/files"));
    } catch (error) {
      setNotice(["http413", "tooLarge"].includes(error.message) ? "uploadTooLarge" : error.message);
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
            <input aria-label={copy.uploadFile} type="file" onChange={upload} disabled={uploading} />
          </label>
          {files.length ? <ul className="file-list">{files.map((name) => (
            <li key={name}>
              <a href={workspaceFileUrl(name)} download>{name}</a>
              {imageFileName(name) && <button type="button" className="artifact-action"
                aria-label={copy.previewImage(name)} onClick={() => setPreview(name)}>{copy.previewFile}</button>}
            </li>
          ))}</ul> : <p className="dialog-empty">{copy.noFiles}</p>}
          {preview && <ImagePreview images={[{ name: preview, url: workspaceFileUrl(preview) }]} copy={copy}
            disabled={disabled} onClose={() => setPreview(null)} onUse={onUse && ((file) => { onClose(); onUse(file); })} />}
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

function workFileLink(href, linkBase) {
  try {
    const url = decodeURIComponent(href);
    const path = url.startsWith("/work/") ? url.slice(6) : url.replace(/^\.\//, "");
    const parts = path.split("/");
    if (!parts.every((part) => /^(?!\.{1,2}$)(?!\.git$)[\p{L}\p{N}_. -]{1,120}$/iu.test(part))) return null;
    return { name: parts.at(-1), path: [linkBase, path].filter(Boolean).join("/") };
  } catch {
    return null;
  }
}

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
    <div className="turn-detail">
      <button type="button" className="turn-detail-toggle" aria-expanded={open} aria-controls={id}
        onClick={() => {
          if (!live && !open) content.current.scrollTop = 0;
          setChoice({ live, open: !open });
        }}>
        {live && <span className="thinking-indicator" aria-hidden="true" />}
        {live ? copy.thinkingNow : copy.thinking}
        <ChevronRight size={14} aria-hidden="true" />
      </button>
      <div id={id} className="turn-detail-body thinking-body" ref={content} hidden={!open} tabIndex={open ? 0 : undefined} onScroll={(event) => {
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

export default function Workbench({ chatSandbox = false }) {
  const [locale, setLocale] = useState(defaultLocale);
  const [workspaceId, setWorkspaceId] = useState(undefined);
  const copy = translations[locale];

  async function loadWorkspace() {
    try {
      const workspace = await requestApi("/api/workspace");
      setWorkspaceId(workspace.id);
    } catch (error) {
      if (error.message !== "signedOut") throw error;
      setWorkspaceId(null);
    }
  }

  useEffect(() => {
    try {
      const saved = localStorage.getItem(localeKey);
      if (isLocale(saved)) setLocale(saved);
    } catch {
      // The workspace is usable when browser storage is disabled.
    }
    loadWorkspace().catch(() => setWorkspaceId(null));
  }, []);

  useEffect(() => { document.documentElement.lang = locale; }, [locale]);

  function toggleLanguage() {
    const chosen = locale === defaultLocale ? "en" : defaultLocale;
    setLocale(chosen);
    try { localStorage.setItem(localeKey, chosen); } catch {}
  }

  function endSession(id) {
    setWorkspaceId((current) => current === id ? null : current);
  }

  if (workspaceId === undefined) return <main className="sign-in" aria-busy="true">{brandName}</main>;
  if (!workspaceId) return <SignIn copy={copy} onToggle={toggleLanguage} onSignIn={loadWorkspace} />;
  return <PersonalWorkbench key={workspaceId} workspaceId={workspaceId}
    chatSandbox={chatSandbox} locale={locale} toggleLanguage={toggleLanguage} endSession={endSession} />;
}

function PersonalWorkbench({ workspaceId, chatSandbox, locale, toggleLanguage, endSession }) {
  const api = requestApi;
  const [chats, setChats] = useState([]);
  const [current, setCurrent] = useState(null);
  const [activeId, setActiveId] = useState(() => {
    const query = new URLSearchParams(location.search);
    return query.has("notice") ? null : query.get("chat");
  });
  const [thinkingByModel, setThinkingByModel] = useState(defaultThinkingLevels);
  const [approvalChoice, setApprovalChoice] = useState(null);
  const approvalMode = approvalChoice ?? current?.runs.at(-1)?.approvalMode ?? defaultApprovalMode;
  const [drafts, setDrafts] = useState(new Map());
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [automationOpen, setAutomationOpen] = useState(false);
  const [automationHighlight, setAutomationHighlight] = useState(null);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [notificationId, setNotificationId] = useState(() => new URLSearchParams(location.search).get("notice"));
  const [focusRun, setFocusRun] = useState(null);
  const [capabilitiesOpen, setCapabilitiesOpen] = useState(false);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [reviewSession, setReviewSession] = useState(null);
  const [newProject, setNewProject] = useState(null);
  const projectDirectory = useProjectDirectory(api, chatSandbox ? workspaceId : null);
  const [capabilities, setCapabilities] = useState(null);
  const catalog = capabilities?.modelOptions;
  const models = (catalog?.models ?? []).map(({ id, configured, imageInput }) =>
    [id, modelLabels.find(([key]) => key === id)?.[1] ?? id, configured, imageInput]);
  const defaultModel = catalog?.models.find(({ id, configured }) => id === catalog.defaultModel && configured)?.id ??
    catalog?.models.find(({ configured }) => configured)?.id ?? catalog?.defaultModel ?? "qwen";
  const [skillVersionId, setSkillVersionId] = useState("");
  const [drawer, setDrawer] = useState(() => {
    const id = new URLSearchParams(location.search).get("artifact");
    return { open: Boolean(id), selection: id ? { id } : null };
  });
  const [inputArtifacts, setInputArtifacts] = useState([]);
  // File objects stay in this signed-in workspace, never in browser storage.
  const draftKey = activeId ?? ("new/" + (newProject?.id ?? ""));
  const { text: draft = "", images = [], modelChoice, temporary = false } = drafts.get(draftKey) ?? {};
  const visionModel = models.find(([, , configured, imageInput]) => configured && imageInput);
  const manualModel = models.find(([id, , configured]) => id === modelChoice && configured);
  const previousModel = current?.runs.at(-1)?.model;
  const preferred = manualModel?.[0] ?? (images.length ? visionModel?.[0] : null) ?? previousModel;
  const model = models.some(([id, , configured]) => id === preferred && configured) ? preferred : defaultModel;
  const modelReady = models.some(([id, , configured]) => id === model && configured);
  const imageModelReady = models.some(([id, , configured, imageInput]) => id === model && configured && imageInput);

  function updateDraft(patch) {
    setDrafts((previous) => {
      const next = new Map(previous);
      const value = { ...next.get(draftKey), ...patch };
      if (value.text || value.images?.length || value.modelChoice || value.temporary) next.set(draftKey, value);
      else next.delete(draftKey);
      return next;
    });
  }
  const setDraft = (text) => updateDraft({ text });
  const [automationInput, setAutomationInput] = useState(null);
  const [notice, setNotice] = useState(null);
  const [revision, setRevision] = useState(0);
  const inputRef = useRef(null);
  const drawerTrigger = useRef(null);
  const bottomRef = useRef(null);
  const followChat = useRef(true);
  const selection = useRef(0);
  const copy = translations[locale];
  const skillCopy = capabilityCopy[locale];
  const activeRun = current?.runs.find(({ status }) => activeStatuses.includes(status));

  async function loadCapabilities(signal) {
    const data = await api("/api/capabilities", { signal });
    if (signal?.aborted) return;
    setCapabilities(data);
    setSkillVersionId((id) => data.skills.some((skill) => skill.id === id && skill.enabled) ? id : "");
  }

  useEffect(() => {
    const controller = new AbortController();
    loadCapabilities(controller.signal).catch(() => {
      if (!controller.signal.aborted && capabilitiesOpen) setNotice("capabilityError");
    });
    return () => controller.abort();
  }, [workspaceId, automationOpen, capabilitiesOpen]);

  useEffect(() => {
    function keyboard(event) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen(true);
      }
      if (event.key === "Escape") setNavOpen(false);
    }
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    api("/api/workbench/chats", { signal: controller.signal }).then((items) => { if (!controller.signal.aborted) setChats(items); }).catch((error) => {
      if (controller.signal.aborted) return;
      if (error.message === "signedOut") endSession(workspaceId);
      else setNotice(error.message);
    });
    return () => controller.abort();
  }, [workspaceId, revision]);

  useEffect(() => {
    if (!activeId) return;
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
        if (thinkingLevels[savedModel]?.includes(savedLevel)) {
          setThinkingByModel((levels) => ({ ...levels, [savedModel]: savedLevel }));
        }
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setNotice(error.message);
        if (error.message === "signedOut") endSession(workspaceId);
        else if (error.message === "notFound") { storeSelectedChat(null); setActiveId(null); }
      });
    return () => controller.abort();
  }, [workspaceId, activeId]);

  useEffect(() => {
    if (!activeRun) return;
    const { id } = activeRun;
    let cursor = activeRun.seq;
    let connection;
    let reconnect;
    let closed = false;
    const connect = () => {
      connection = new EventSource(`/api/workbench/runs/${id}/events?after=${cursor}`);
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
            const record = event.automaticApproval ?? (reviewed && { id: reviewed.id, tool: reviewed.tool,
              target: reviewed.args.name ?? reviewed.args.command, outcome: event.approvalOutcome });
            return { ...run, seq, answer: (event.resetOutput?.answer ?? run.answer) + (event.delta ?? ""),
              thinking: (event.resetOutput?.thinking ?? run.thinking ?? "") + (event.thinkingDelta ?? ""),
              memoryRefs: event.memoryRefs ?? run.memoryRefs, status: event.status || run.status,
              approvalState: event.status && !activeStatuses.includes(event.status) ? null :
                event.approval ? "waitingApproval" : event.approvalDecision === "approve" ? "resuming" : run.approvalState,
              approvalDecision: event.approval !== undefined ? null : event.approvalDecision ?? run.approvalDecision,
              approval: event.approval === undefined ? run.approval : event.approval,
              approvalRecords: record ? [...approvalRecords, record] : approvalRecords,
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

  useEffect(() => {
    if (!notificationId) return;
    const controller = new AbortController();
    api(`/api/notifications/${encodeURIComponent(notificationId)}`, { signal: controller.signal }).then((target) => {
      if (controller.signal.aborted) return;
      if (target.chatId) {
        selectChat(target.chatId, true);
        followChat.current = false;
        setFocusRun({ id: target.executionId ?? target.runId, approvalId: target.approvalId });
      } else if (target.kind === "automation") {
        showAutomation(true);
        setAutomationHighlight(target.runId);
      }
    }, (error) => {
      if (controller.signal.aborted) return;
      if (error.message === "signedOut") endSession(workspaceId);
      else setNotice("invalidLink");
    });
    return () => controller.abort();
  }, [api, notificationId, workspaceId]);

  useEffect(() => {
    if (!focusRun || !current?.runs.some(({ id }) => id === focusRun.id)) return;
    const element = document.getElementById(`approval-${focusRun.approvalId}`) ?? document.getElementById(`run-${focusRun.id}`);
    element?.scrollIntoView({ block: "start" });
    element?.focus({ preventScroll: true });
  }, [current?.id, focusRun]);

  function clearNotificationLink() {
    setNotificationId(null);
    setFocusRun(null);
    setAutomationHighlight(null);
    const url = new URL(location.href);
    if (url.searchParams.has("notice")) {
      url.searchParams.delete("notice");
      history.replaceState(null, "", url);
    }
  }

  function selectChat(id, keepNotice = false) {
    if (!keepNotice) clearNotificationLink();
    selection.current += 1;
    followChat.current = true;
    setAutomationOpen(false);
    setNotificationsOpen(false);
    setCapabilitiesOpen(false);
    setProjectsOpen(false);
    setNewProject(null);
    setSkillVersionId("");
    setApprovalChoice(null);
    setInputArtifacts([]);
    setDragging(false);
    setDrawer({ open: false, selection: null });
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
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function addImages(files) {
    if (!files.length || busy) return;
    const totalBytes = [...images.map(({ file }) => file), ...files].reduce((sum, file) => sum + file.size, 0);
    if (files.some(({ size, type, name }) => !size ||
        !(chatImageTypes.includes(type) || ((!type || type === "application/octet-stream") && imageFileName(name))))) {
      setNotice("invalidChatImage");
    } else if (images.length + files.length > maxChatImages) {
      setNotice("tooManyChatImages");
    } else if (totalBytes > maxChatImageTotalBytes || files.some(({ size }) => size > maxChatImageBytes)) {
      setNotice("chatImageTooLarge");
    } else {
      updateDraft({ images: [...images, ...files.map((file) => ({ id: clientUUID(), name: file.name, file }))] });
      requestAnimationFrame(() => inputRef.current?.focus());
      setNotice(null);
    }
  }

  async function send(event) {
    event.preventDefault();
    const prompt = draft.trim();
    if ((!prompt && !images.length) || sending || activeRun || !modelReady || (activeId && !current)) return;
    if (images.length && !imageModelReady) {
      setNotice("imageModelRequired");
      return;
    }
    setSending(true);
    setNotice(null);
    const selectionAtSend = selection.current;
    try {
      const id = activeId ?? clientUUID();
      const runId = clientUUID();
      const data = {
        id, runId, model, prompt, locale, skillVersionId: skillVersionId || null, thinkingLevel: thinkingByModel[model],
        temporary: !activeId ? temporary : undefined, projectId: !activeId ? newProject?.id : undefined,
        artifactIds: inputArtifacts.map(({ id }) => id), approvalMode,
      };
      if (images.length) {
        const body = new FormData();
        data.imageSources = images.map(({ file }) => file.reference ?? null);
        body.set("message", JSON.stringify(data));
        for (const { file } of images) if (!file.reference) body.append("images", file);
        await api("/api/chat", { method: "POST", body });
      } else {
        await api("/api/chat", { data });
      }
      updateDraft({ text: "", images: [], modelChoice: null, temporary: false });
      if (selection.current === selectionAtSend) {
        if (!activeId) {
          setActiveId(id);
          storeSelectedChat(id);
          setNewProject(null);
        }
        followChat.current = true;
        setInputArtifacts([]);
        if (activeId) {
          const chat = await api(`/api/workbench/chats/${id}`);
          if (selection.current === selectionAtSend) setCurrent(chat);
        }
      }
      setRevision((value) => value + 1);
    } catch (error) {
      if (selection.current === selectionAtSend) setNotice(error.message);
      if (error.message === "signedOut") endSession(workspaceId);
    } finally {
      setSending(false);
    }
  }

  function showAutomation(keepNotice = false) {
    if (!keepNotice) clearNotificationLink();
    setProjectsOpen(false);
    setAutomationOpen(true);
    setNotificationsOpen(false);
    setCapabilitiesOpen(false);
    setNavOpen(false);
    setAutomationInput(null);
    setNotice(null);
  }

  function showCapabilities() {
    clearNotificationLink();
    setProjectsOpen(false);
    setAutomationOpen(false);
    setNotificationsOpen(false);
    setCapabilitiesOpen(true);
    setNavOpen(false);
    setNotice(null);
  }

  function useConnector(prompt) {
    // Automation transcripts have no composer. Keep the project and any unsent draft.
    const fresh = Boolean(current?.automationRunId);
    const key = fresh ? "new/" + (project?.id ?? "") : draftKey;
    const existing = drafts.get(key)?.text;
    const text = existing ? existing + "\n\n" + prompt : prompt;
    if (text.length > 12000) {
      setNotice("draftFull");
      return;
    }
    if (fresh) startNew(project);
    else setCapabilitiesOpen(false);
    setNotice(null);
    setDrafts((previous) => new Map(previous).set(key, { ...previous.get(key), text }));
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(text.length, text.length);
    });
  }

  function showProjects(session = null) {
    clearNotificationLink();
    setAutomationOpen(false);
    setNotificationsOpen(false);
    setCapabilitiesOpen(false);
    setProjectsOpen(true);
    setReviewSession(typeof session === "string" ? session : null);
    setNavOpen(false);
    setNotice(null);
  }

  function showNotifications() {
    clearNotificationLink();
    closeArtifact();
    setNotificationsOpen(true);
    setProjectsOpen(false);
    setAutomationOpen(false);
    setCapabilitiesOpen(false);
    setNavOpen(false);
    setNotice(null);
  }

  function closeArtifact() {
    setDrawer({ open: false, selection: null });
    const url = new URL(location.href);
    if (url.searchParams.has("artifact")) {
      url.searchParams.delete("artifact");
      history.replaceState(null, "", url);
    }
  }

  function showArtifact(id) {
    setDrawer({ open: true, selection: { id } });
  }

  async function stop() {
    if (!activeRun) return;
    await api(`/api/workbench/runs/${activeRun.id}/cancel`, { data: {} }).catch((error) => setNotice(error.message));
  }

  async function signOut() {
    try {
      await requestApi("/api/auth/sign-out", { data: {} });
      storeSelectedChat(null);
      closeArtifact();
      endSession(workspaceId);
    } catch (error) {
      setNotice(error.message);
    }
  }

  const alertsCopy = notificationCopy[locale];
  const runCopy = executionCopy[locale];
  const chatProject = chatSandbox && current?.projectId && projectDirectory.items.find(({ id }) => id === current.projectId);
  const project = chatProject || (!activeId && newProject) || null;
  const chatScreen = !projectsOpen && !automationOpen && !capabilitiesOpen && !notificationsOpen;
  const busy = sending || Boolean(activeRun) || Boolean(activeId && !current);
  const projectSelection = chatSandbox && !activeId && {
    ...projectDirectory,
    choose: (id) => {
      setNewProject(projectDirectory.items.find((item) => item.id === id) ?? null);
      setInputArtifacts([]);
      if (drawer.open) setDrawer({ open: true, selection: null });
    },
  };
  const locationControl = (projectSelection || project) && <ComposerLocation locale={locale}
    project={project} selection={projectSelection} disabled={busy}
    onFiles={() => setFilesOpen(true)} onProject={() => showProjects()} />;
  const artifactControls = {
    api, locale, project: project?.id, value: inputArtifacts, onChange: setInputArtifacts, disabled: busy,
    allowArtifacts: chatSandbox, onFiles: () => setFilesOpen(true),
  };
  const canAttach = chatScreen && !current?.automationRunId;
  const useImage = canAttach ? (file) => {
    addImages([file]);
    if (drawer.open) closeArtifact();
  } : null;
  const composer = <Composer locale={locale} temporary={activeId ? !!current?.temporary : temporary}
    onTemporary={activeId ? null : (temporary) => updateDraft({ temporary })} draft={draft} inputRef={inputRef} generating={Boolean(activeRun)}
    locationControl={locationControl}
    busy={busy} model={model} models={models} modelReady={modelReady} onModel={(modelChoice) => updateDraft({ modelChoice })}
    artifactControls={artifactControls}
    images={images} onImages={addImages} onRemoveImage={(id) => {
      updateDraft({ images: images.filter((image) => image.id !== id) });
      setNotice(null);
    }} imageModelReady={imageModelReady} visionModel={visionModel}
    hasHistoricalImages={current?.runs.some((run) => run.images?.length > 0)}
    approvalMode={approvalMode} onApprovalMode={setApprovalChoice}
    thinkingLevel={thinkingByModel[model]} onThinkingLevel={(level) => setThinkingByModel((levels) => ({ ...levels, [model]: level }))}
    onDraft={setDraft} onSend={send} onStop={stop} copy={copy} skills={capabilities?.skills ?? []}
    skillVersionId={skillVersionId} onSkill={setSkillVersionId} skillCopy={skillCopy} />;

  return (
    <div className={`workbench${drawer.open ? " with-files-drawer" : ""}`}>
      <Sidebar chats={chats} activeId={chatScreen ? activeId : null} automation={automationOpen} capabilities={capabilitiesOpen} open={navOpen} onClose={() => setNavOpen(false)}
        onNew={() => startNew()} onSearch={() => setSearchOpen(true)} onSelect={selectChat} onAutomation={() => showAutomation()} onCapabilities={showCapabilities} locale={locale} copy={copy}
        projects={projectsOpen} onProjects={chatSandbox ? showProjects : null} notifications={notificationsOpen} onNotifications={showNotifications} />
      <main className="main-panel"
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = canAttach && !busy ? "copy" : "none";
          setDragging(canAttach);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false);
        }}
        onDrop={(event) => {
          setDragging(false);
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          if (canAttach && !busy) addImages(Array.from(event.dataTransfer.files));
        }}>
        {dragging && canAttach && <div className="chat-image-drop" role="status">
          <strong>{busy ? copy.dropBusy : copy.dropImage}</strong>{!busy && <small>{copy.imageLimits}</small>}
        </div>}
        <header className="topbar">
          <button type="button" className="icon-button open-nav" aria-label={copy.openNavigation} aria-expanded={navOpen} onClick={() => setNavOpen(true)}><Menu size={21} /></button>
          <div className="crumb"><span>{copy.workspace}</span><ChevronRight size={14} /><strong>{notificationsOpen ? alertsCopy.title : projectsOpen ? projectCopy[locale].title : automationOpen ? automationCopy[locale].title : capabilitiesOpen ? skillCopy.title : current?.title ?? newProject?.name ?? copy.newTaskTitle}</strong></div>
          {chatScreen && project && <span className="topbar-project" title={project.name}>{project.name}</span>}
          {!drawer.open && <button ref={drawerTrigger} type="button" className="icon-button" aria-label={runCopy.panel}
            title={runCopy.panel} aria-expanded={false} onClick={() => setDrawer({ open: true, selection: null })}>
            <PanelRightOpen size={18} /></button>}
          <button type="button" className="icon-button" aria-label={copy.files} title={copy.files} onClick={() => setFilesOpen(true)}><FolderOpen size={18} /></button>
          <LanguageToggle copy={copy} onToggle={toggleLanguage} />
          <button type="button" className="icon-button" aria-label={copy.signOut} title={copy.signOut} onClick={signOut}><LogOut size={18} /></button>
        </header>
        {notice && <p role="status" className="storage-notice">{notice === "invalidLink" ? alertsCopy.invalidLink : notice === "capabilityError" ? skillCopy.capabilityError : runCopy[notice] || skillCopy.errors[notice] || statusLabel(copy, notice)}</p>}
        {notificationsOpen ? <Notifications api={api} locale={locale} /> : projectsOpen ? <Projects key={workspaceId} api={api} locale={locale} directory={projectDirectory}
            currentChat={current} projectId={current?.projectId ?? newProject?.id}
            onChat={selectChat} onArtifact={showArtifact} onNew={startNew} reviewSession={reviewSession} />
          : capabilitiesOpen ? <Capabilities onUse={sending || (activeId && !current) ? null : useConnector} projects={projectDirectory.items} api={api} locale={locale} capabilities={capabilities} reload={loadCapabilities} /> : automationOpen ? (
          <AutomationPanel api={api} locale={locale} models={models}
            key={automationHighlight ?? "history"} highlight={automationHighlight} onShowAll={clearNotificationLink}
            onPreviewArtifact={showArtifact} onOpenRun={selectChat} capabilities={capabilities}
            projects={chatSandbox ? projectDirectory.items : null} draftInput={automationInput}
            clearDraftInput={() => setAutomationInput(null)} />
        ) : current ? (
          <div className="chat-view">
            <div className="messages" aria-label={copy.chatContent} onScroll={(event) => {
              const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
              followChat.current = scrollHeight - scrollTop - clientHeight < 80;
            }}>
              <div className="message-column">
                {current.runs.map((run) => (
                  <div className={`chat-turn${run.id === focusRun?.id ? " notification-highlight" : ""}`}
                    id={`run-${run.id}`} tabIndex={run.id === focusRun?.id ? -1 : undefined} key={run.id}>
                    <div className="user-turn">
                      <ChatImages images={run.images} copy={copy} onUse={useImage} disabled={busy} />
                      {run.prompt && <p>{run.prompt}</p>}
                    </div>
                    {(run.inputs?.length > 0) && <div className="turn-inputs">
                      {run.inputs?.map(({ id, name, sha256 }) => <button key={id} type="button" className="artifact-chip"
                        title={sha256} onClick={() => showArtifact(id)}><span>{name}</span></button>)}
                    </div>}
                    {(run.answer || run.thinking || run.approvalRecords?.length > 0 || run.usage || run.artifacts?.length > 0 || activeStatuses.includes(run.status)) && (
                      <div className="assistant-turn">
                        <span className="assistant-mark"><Sparkles size={16} strokeWidth={1.8} /></span>
                        <div className="assistant-content">
                          {run.thinking && <ThinkingPanel run={run} active={activeStatuses.includes(run.status)} copy={copy} />}
                          {run.approvalRecords?.length > 0 && <ToolApprovalHistory records={run.approvalRecords} locale={locale} />}
                          {run.answer && <div className="assistant-answer"><ReactMarkdown remarkPlugins={[remarkGfm]}
                            components={project ? { ...markdownComponents, a: ({ href, children }) => {
                              const file = workFileLink(href, run.legacyLinkBase);
                              return file ? <button type="button" className="inline-file-link" onClick={() =>
                                setDrawer({ open: true, selection: { file } })}>{children}</button>
                                : <SourceLink href={href}>{children}</SourceLink>;
                            } } : markdownComponents}>{run.answer}</ReactMarkdown></div>}
                          {!run.approval && !run.answer && !run.thinking && activeStatuses.includes(run.status) && <span className="generating-label" role="status">{copy.generating}</span>}
                          {run.artifacts?.length > 0 && <ArtifactCards artifacts={run.artifacts} locale={locale} onPreview={showArtifact} />}
                          {run.memoryRefs?.length > 0 && <MemoryRefs refs={run.memoryRefs} projectId={current.projectId} locale={locale} />}
                          {run.usage && <TurnUsage usage={run.usage} locale={locale} copy={copy} />}
                        </div>
                      </div>
                    )}
                    {!run.approval && run.approvalState === "resuming" &&
                      <p className="chat-notice" role="status">{runCopy.resuming}</p>}
                    {run.approval && activeStatuses.includes(run.status) && <div id={`approval-${run.approval.id}`} tabIndex={-1}>
                      <ToolApproval key={run.approval.id}
                      approval={run.approval} decision={run.approvalDecision} locale={locale}
                      workspaceName={copy.localWorkspace}
                      decide={(id, decision) => api(`/api/workbench/runs/${run.id}/approval`, { data: { id, decision } })} /></div>}
                    {activeStatuses.includes(run.status) && ["queued", "limited"].includes(run.sandboxState) &&
                      <p className="chat-notice" role="status">{statusLabel(copy, run.sandboxState === "queued" ? "chatSandboxQueued" : "chatSandboxQuotaExceeded")}</p>}
                    {run.error && <p className="chat-notice" role="status">{runCopy[run.error] || skillCopy.errors[run.error] || statusLabel(copy, run.error)}</p>}
                  </div>
                ))}
                <div ref={bottomRef} />
              </div>
            </div>
            <div className="chat-compose">{current.automationRunId
              ? activeRun && <button type="button" className="automation-button" onClick={stop}>{copy.stop}</button>
              : composer}</div>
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
      {searchOpen && <SearchDialog api={api} onClose={() => setSearchOpen(false)} onSelect={selectChat} locale={locale} copy={copy} />}
      {filesOpen && <FilesDialog api={api} copy={copy} disabled={busy} onUse={useImage} onClose={() => setFilesOpen(false)} />}
      {drawer.open && <ProjectFilesDrawer key={`${activeId ?? "new"}/${project?.id ?? ""}`}
        api={api} locale={locale} project={project} chat={current}
        busy={busy} onUseImage={useImage}
        generation={`${activeRun?.id ?? ""}/${activeRun?.approval?.id ?? ""}/${activeRun?.approvalDecision ?? ""}/${revision}`}
        selection={drawer.selection} setSelection={(value) => setDrawer((state) => ({ ...state, selection: value }))}
        onClose={() => {
          closeArtifact();
          requestAnimationFrame(() => { if (document.activeElement === document.body) drawerTrigger.current?.focus(); });
        }} onReview={() => { closeArtifact(); showProjects(current?.id); }}
        onUse={automationOpen && chatSandbox ? (file) => {
          setAutomationInput(file);
          closeArtifact();
        } : chatScreen && !current?.automationRunId && chatSandbox && !busy && inputArtifacts.length < 8 ? (file) => {
          if (file.projectId && file.projectId !== project?.id) return setNotice("notFound");
          setInputArtifacts((items) => items.some(({ id }) => id === file.id) ? items : [...items, file]);
          closeArtifact();
          requestAnimationFrame(() => inputRef.current?.focus());
        } : null} markdownComponents={markdownComponents} />}
    </div>
  );
}
