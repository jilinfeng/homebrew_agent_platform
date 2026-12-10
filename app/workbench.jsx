"use client";

import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowDownRight, ArrowUp, CalendarDays, ChevronRight, FolderOpen, House, Languages, LibraryBig, ListTodo, LogOut,
  Mail, Menu, MessageCircle, Plus, Search, Sparkles, Square, X,
} from "lucide-react";
import { brandName, defaultLocale, isLocale, translations } from "./i18n.js";
import AutomationPanel from "./automations.jsx";
import { automationCopy } from "./automation-copy.js";

const localeKey = "agent-workbench:locale";
const previewKey = "home-agent-workbench:v1";
const activeStatuses = ["queued", "running"];
const models = [
  ["deepseek", "DeepSeek Flash"],
  ["glm", "GLM-5.3-Flash"],
  ["qwen", "Qwen"],
];
const pendingIcons = [Sparkles, LibraryBig];
const starterIcons = [ListTodo, CalendarDays, Mail];

function recentTime(value, locale, copy) {
  const date = new Date(value);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(date);
  today.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return copy.yesterday;
  return new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric" }).format(date);
}

function Sidebar({ chats, activeId, open, onClose, onNew, onSearch, onSelect, onAutomation, automation, importPreview, importing, locale, copy }) {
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
          <span className="section-label">{copy.workspace}</span>
          <button type="button" className="feature-link automation-entry" aria-current={automation ? "page" : undefined} onClick={onAutomation}>
            <CalendarDays size={17} strokeWidth={1.7} /><span>{copy.links[0]}</span>
          </button>
          {pendingIcons.map((Icon, index) => (
            <button type="button" className="feature-link" key={index} disabled>
              <Icon size={17} strokeWidth={1.7} /><span>{copy.links[index + 1]}<small>{copy.pending}</small></span>
            </button>
          ))}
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

function SearchDialog({ onClose, onSelect, locale, copy }) {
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
  }, [normalized]);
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

function Composer({ draft, inputRef, generating, busy, model, onModel, onDraft, onSend, onStop, onBriefing, briefingBusy, briefingLabel, copy }) {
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
      <div className="composer-tools">
        <label className="model-chip">
          <span aria-hidden="true" />
          <select value={model} onChange={(event) => onModel(event.target.value)} aria-label={copy.model} disabled={busy}>
            {models.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <div className="composer-actions">
          <button type="button" className="automation-button composer-briefing" onClick={onBriefing}
            disabled={briefingBusy || draft.trim().length > 1000}>{briefingLabel}</button>
          <span className="keyboard-hint">{copy.submitHint}</span>
          {generating ? <button className="send-button stop-button" type="button" aria-label={copy.stop} title={copy.stop} onClick={onStop}><Square size={15} fill="currentColor" /></button>
            : <button className="send-button" type="submit" aria-label={copy.send} title={copy.send} disabled={busy || !draft.trim()}><ArrowUp size={19} strokeWidth={2} /></button>}
        </div>
      </div>
    </form>
  );
}

async function api(url, { data, ...options } = {}) {
  const response = await fetch(url, data === undefined ? options : {
    ...options,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error || `http${response.status}`);
  return body;
}

function statusLabel(copy, error) {
  return Object.hasOwn(copy.errors, error) ? copy.errors[error] : copy.errors.sendFailed;
}

function FilesDialog({ copy, onClose }) {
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
            <li key={name}><a href={`/api/workbench/files?name=${encodeURIComponent(name)}`} download>{name}</a></li>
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
      await api("/api/auth/sign-in/email", { data });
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

export default function Workbench() {
  const [locale, setLocale] = useState(defaultLocale);
  const [account, setAccount] = useState(undefined);
  const [chats, setChats] = useState([]);
  const [current, setCurrent] = useState(null);
  const [activeId, setActiveId] = useState(null);
  const [model, setModel] = useState("qwen");
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [automationOpen, setAutomationOpen] = useState(false);
  const [highlightRun, setHighlightRun] = useState(null);
  const [briefingBusy, setBriefingBusy] = useState(false);
  const briefingRequest = useRef(null);
  const [notice, setNotice] = useState(null);
  const [revision, setRevision] = useState(0);
  const [hasPreview, setHasPreview] = useState(false);
  const [importing, setImporting] = useState(false);
  const inputRef = useRef(null);
  const bottomRef = useRef(null);
  const selection = useRef(0);
  const copy = translations[locale];
  const activeRun = current?.runs.find(({ status }) => activeStatuses.includes(status));

  async function loadAccount() {
    const session = await api("/api/auth/get-session");
    setAccount(session?.user ?? null);
    if (session?.user) setActiveId(new URL(location.href).searchParams.get("chat"));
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
    if (!account) return;
    const controller = new AbortController();
    api("/api/workbench/chats", { signal: controller.signal }).then(setChats).catch((error) => {
      if (controller.signal.aborted) return;
      if (error.message === "signedOut") setAccount(null);
      else setNotice(error.message);
    });
    return () => controller.abort();
  }, [account, revision]);

  useEffect(() => {
    if (!account || !activeId) return;
    const controller = new AbortController();
    api(`/api/workbench/chats/${encodeURIComponent(activeId)}`, { signal: controller.signal })
      .then((chat) => {
        setCurrent((visible) => {
          if (visible?.id !== chat.id) return chat;
          const known = new Map(visible.runs.map((run) => [run.id, run]));
          return { ...chat, runs: chat.runs.map((run) => (known.get(run.id)?.seq > run.seq ? known.get(run.id) : run)) };
        });
        setModel(chat.runs.at(-1)?.model || "qwen");
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setNotice(error.message);
        if (error.message === "signedOut") setAccount(null);
        else if (error.message === "notFound") { storeSelectedChat(null); setActiveId(null); }
      });
    return () => controller.abort();
  }, [account, activeId]);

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
          runs: chat.runs.map((run) => run.id === id && seq > run.seq
            ? { ...run, seq, answer: run.answer + (event.delta || ""), status: event.status || run.status, error: event.error }
            : run),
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
  }, [activeRun?.id]);

  useEffect(() => { bottomRef.current?.scrollIntoView({ block: "end" }); }, [current]);

  function selectChat(id) {
    selection.current += 1;
    setAutomationOpen(false);
    if (id !== activeId) setCurrent(null);
    setActiveId(id);
    storeSelectedChat(id);
    setNotice(null);
    setNavOpen(false);
    setSearchOpen(false);
  }

  function startNew() {
    selectChat(null);
    setDraft("");
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  async function send(event) {
    event.preventDefault();
    const prompt = draft.trim();
    if (!account || !prompt || sending || activeRun) return;
    setSending(true);
    setNotice(null);
    const id = activeId ?? crypto.randomUUID();
    const runId = crypto.randomUUID();
    const selectionAtSend = selection.current;
    try {
      await api("/api/chat", { data: { id, runId, model, prompt, locale } });
      const chat = await api(`/api/workbench/chats/${id}`);
      if (selection.current === selectionAtSend) {
        if (id !== activeId) { setActiveId(id); storeSelectedChat(id); }
        setCurrent(chat);
        setDraft("");
      }
      setRevision((value) => value + 1);
    } catch (error) {
      setNotice(error.message);
      if (error.message === "signedOut") setAccount(null);
    } finally {
      setSending(false);
    }
  }

  function showAutomation(runId = null) {
    setHighlightRun(runId);
    setAutomationOpen(true);
    setNavOpen(false);
    setNotice(null);
  }

  async function queueBriefing() {
    if (briefingBusy) return;
    setBriefingBusy(true);
    const topic = draft.trim();
    const chatId = current?.id;
    const payload = { topic, model, chatId };
    if (JSON.stringify(briefingRequest.current?.payload) !== JSON.stringify(payload)) {
      briefingRequest.current = { id: crypto.randomUUID(), payload };
    }
    try {
      const { id } = await api("/api/automations/briefing", { data: { ...payload, id: briefingRequest.current.id } });
      briefingRequest.current = null;
      showAutomation(id);
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBriefingBusy(false);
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
    if (!activeRun) return;
    await api(`/api/workbench/runs/${activeRun.id}/cancel`, { data: {} }).catch((error) => setNotice(error.message));
  }

  async function signOut() {
    try {
      await api("/api/auth/sign-out", { data: {} });
      selectChat(null);
      setAccount(null);
      setChats([]);
      setDraft("");
    } catch (error) {
      setNotice(error.message);
    }
  }

  if (account === undefined) return <main className="sign-in" aria-busy="true">{brandName}</main>;
  if (!account) return <SignIn copy={copy} onToggle={toggleLanguage} onSignIn={loadAccount} />;

  const composer = <Composer draft={draft} inputRef={inputRef} generating={Boolean(activeRun)}
    busy={sending || Boolean(activeRun) || Boolean(activeId && !current)} model={model} onModel={setModel}
    onDraft={setDraft} onSend={send} onStop={stop} onBriefing={queueBriefing} briefingBusy={briefingBusy}
    briefingLabel={automationCopy[locale].makeBriefing} copy={copy} />;

  return (
    <div className="workbench">
      <Sidebar chats={chats} activeId={automationOpen ? null : activeId} automation={automationOpen} open={navOpen} onClose={() => setNavOpen(false)}
        onNew={startNew} onSearch={() => setSearchOpen(true)} onSelect={selectChat} onAutomation={() => showAutomation()} locale={locale} copy={copy}
        importPreview={hasPreview ? importPreview : null} importing={importing} />
      <main className="main-panel">
        <header className="topbar">
          <button type="button" className="icon-button open-nav" aria-label={copy.openNavigation} aria-expanded={navOpen} onClick={() => setNavOpen(true)}><Menu size={21} /></button>
          <div className="crumb"><span>{copy.workspace}</span><ChevronRight size={14} /><strong>{automationOpen ? automationCopy[locale].title : current?.title ?? copy.newTaskTitle}</strong></div>
          <button type="button" className="icon-button" aria-label={copy.files} title={copy.files} onClick={() => setFilesOpen(true)}><FolderOpen size={18} /></button>
          <LanguageToggle copy={copy} onToggle={toggleLanguage} />
          <button type="button" className="icon-button" aria-label={copy.signOut} title={copy.signOut} onClick={signOut}><LogOut size={18} /></button>
        </header>
        {notice && <p role="status" className="storage-notice">{statusLabel(copy, notice)}</p>}
        {automationOpen ? (
          <AutomationPanel key={highlightRun || "automation"} api={api} locale={locale} models={models}
            highlight={highlightRun} markdownComponents={markdownComponents} />
        ) : current ? (
          <div className="chat-view">
            <div className="messages" aria-label={copy.chatContent}>
              <div className="message-column">
                {current.runs.map((run) => (
                  <div className="chat-turn" key={run.id}>
                    <div className="user-turn"><p>{run.prompt}</p></div>
                    {(run.answer || activeStatuses.includes(run.status)) && (
                      <div className="assistant-turn">
                        <span className="assistant-mark"><Sparkles size={16} strokeWidth={1.8} /></span>
                        <div className="assistant-content">{run.answer
                          ? <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>{run.answer}</ReactMarkdown>
                          : <span className="generating-label" role="status">{copy.generating}</span>}</div>
                      </div>
                    )}
                    {run.error && <p className="chat-notice" role="status">{statusLabel(copy, run.error)}</p>}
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
      {searchOpen && <SearchDialog onClose={() => setSearchOpen(false)} onSelect={selectChat} locale={locale} copy={copy} />}
      {filesOpen && <FilesDialog copy={copy} onClose={() => setFilesOpen(false)} />}
    </div>
  );
}
