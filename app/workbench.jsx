"use client";

import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowDownRight, ArrowUp, CalendarDays, ChevronRight, House, Languages, LibraryBig, ListTodo,
  Mail, Menu, MessageCircle, Plus, Search, Sparkles, Square, X,
} from "lucide-react";
import { brandName, defaultLocale, isLocale, translations } from "./i18n.js";

const storageKey = "home-agent-workbench:v1";
const pendingIcons = [CalendarDays, Sparkles, LibraryBig];
const starterIcons = [ListTodo, CalendarDays, Mail];

function recentTime(value, locale, copy) {
  const date = new Date(value);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(date);
  today.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return copy.yesterday;
  return new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric" }).format(date);
}

function Sidebar({ chats, activeId, open, onClose, onNew, onSearch, onSelect, locale, copy }) {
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
          {pendingIcons.map((Icon, index) => (
            <button type="button" className="feature-link" key={index} disabled>
              <Icon size={17} strokeWidth={1.7} /><span>{copy.links[index]}<small>{copy.pending}</small></span>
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

        <div className="workspace-label">
          <span className="workspace-icon"><House size={16} strokeWidth={1.75} /></span>
          <span><strong>{copy.localWorkspace}</strong><small>{copy.savedLocally}</small></span>
        </div>
      </aside>
    </>
  );
}

function SearchDialog({ chats, onClose, onSelect, locale, copy }) {
  const dialog = useRef(null);
  const [query, setQuery] = useState("");
  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);
  const normalized = query.trim().toLocaleLowerCase();
  const matches = chats.filter((chat) => [chat.title, ...chat.messages.map((message) => message.text)]
    .some((value) => value.toLocaleLowerCase().includes(normalized)));
  return (
    <dialog ref={dialog} className="search-dialog" aria-label={copy.search} onCancel={onClose} onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="dialog-inner">
        <div className="dialog-field">
          <Search size={19} />
          <input autoFocus placeholder={copy.searchInput} aria-label={copy.searchInput} value={query} onChange={(event) => setQuery(event.target.value)} />
          <button className="icon-button" type="button" onClick={onClose} aria-label={copy.closeSearch}><X size={19} /></button>
        </div>
        <div className="dialog-results">
          <p className="section-label">{normalized ? copy.searchResults : copy.recent}</p>
          {matches.length ? matches.map((chat) => (
            <button type="button" className="dialog-result" key={chat.id} onClick={() => onSelect(chat.id)}>
              <MessageCircle size={17} /><span>{chat.title}</span><time dateTime={chat.updatedAt}>{recentTime(chat.updatedAt, locale, copy)}</time><ChevronRight size={15} />
            </button>
          )) : <p className="dialog-empty">{normalized ? copy.searchEmpty : copy.dialogEmpty}</p>}
        </div>
      </div>
    </dialog>
  );
}

function Composer({ draft, inputRef, generating, busy, onDraft, onSend, onStop, copy }) {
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
        <span className="model-chip"><span />{copy.model}</span>
        <div className="composer-actions">
          <span className="keyboard-hint">{copy.submitHint}</span>
          {generating ? <button className="send-button stop-button" type="button" aria-label={copy.stop} title={copy.stop} onClick={onStop}><Square size={15} fill="currentColor" /></button>
            : <button className="send-button" type="submit" aria-label={copy.send} title={copy.send} disabled={busy || !draft.trim()}><ArrowUp size={19} strokeWidth={2} /></button>}
        </div>
      </div>
    </form>
  );
}

async function streamReply(response, onDelta) {
  if (!response.ok || !response.body) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || "sendFailed");
  }

  let done = false;
  let buffer = "";
  function consume(line) {
    if (!line.trim()) return;
    const event = JSON.parse(line);
    if (event.error) throw new Error(event.error);
    if (event.delta) onDelta(event.delta);
    if (event.done) done = true;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      const lines = (buffer + decoder.decode(value, { stream: true })).split("\n");
      buffer = lines.pop();
      lines.forEach(consume);
    }
  } finally {
    reader.releaseLock();
  }
  consume(buffer + decoder.decode());
  if (!done) throw new Error("disconnected");
}

export default function Workbench() {
  const [locale, setLocale] = useState(defaultLocale);
  const [chats, setChats] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [ready, setReady] = useState(false);
  const [draft, setDraft] = useState("");
  const [pendingId, setPendingId] = useState(null);
  const [navOpen, setNavOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const inputRef = useRef(null);
  const controllerRef = useRef(null);
  const bottomRef = useRef(null);
  const copy = translations[locale];

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey));
      if (Array.isArray(saved?.chats)) {
        setChats(saved.chats);
        setActiveId(saved.activeId ?? null);
      }
      if (isLocale(saved?.locale)) setLocale(saved.locale);
    } catch {
      setStorageError(true);
    } finally {
      setReady(true);
    }
  }, []);

  useEffect(() => {
    if (!ready) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify({ chats, activeId, locale }));
    } catch {
      setStorageError(true);
    }
  }, [activeId, chats, locale, ready]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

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

  const current = chats.find((chat) => chat.id === activeId);
  const generating = Boolean(current && pendingId === current.id);
  const sortedChats = [...chats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [current?.id, current?.messages, current?.error, generating]);

  function selectChat(id) {
    setActiveId(id);
    setNavOpen(false);
    setSearchOpen(false);
  }

  function startNew() {
    selectChat(null);
    setDraft("");
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function useStarter(prompt) {
    setDraft(prompt);
    inputRef.current?.focus();
  }

  async function send(event) {
    event.preventDefault();
    const prompt = draft.trim();
    if (!ready || !prompt || controllerRef.current) return;

    const id = current?.id ?? crypto.randomUUID();
    const assistantId = crypto.randomUUID();
    const messages = [
      { id: crypto.randomUUID(), role: "user", text: prompt },
      { id: assistantId, role: "assistant", text: "" },
    ];
    const now = new Date().toISOString();
    const chat = {
      id,
      title: current?.title ?? Array.from(prompt.replace(/\s+/g, " ")).slice(0, 34).join(""),
      messages: [...(current?.messages ?? []), ...messages],
      updatedAt: now,
    };
    const controller = new AbortController();
    controllerRef.current = controller;
    setPendingId(id);
    setActiveId(id);
    setDraft("");
    setChats((list) => [chat, ...list.filter((item) => item.id !== id)]);
    function updateChat(change) {
      setChats((list) => list.map((item) => item.id === id ? change(item) : item));
    }

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, prompt, locale }),
        signal: controller.signal,
      });
      await streamReply(response, (delta) => updateChat((item) => ({
        ...item,
        messages: item.messages.map((message) => message.id === assistantId ? { ...message, text: message.text + delta } : message),
      })));
    } catch (error) {
      updateChat((item) => ({ ...item, error: controller.signal.aborted ? "stopped" : error.message }));
    } finally {
      updateChat((item) => ({ ...item, messages: item.messages.filter((message) => message.text) }));
      controllerRef.current = null;
      setPendingId(null);
    }
  }

  const composer = <Composer draft={draft} inputRef={inputRef} generating={generating}
    busy={Boolean(pendingId) || !ready} onDraft={setDraft} onSend={send} onStop={() => controllerRef.current?.abort()} copy={copy} />;

  return (
    <div className="workbench">
      <Sidebar chats={sortedChats} activeId={activeId} open={navOpen} onClose={() => setNavOpen(false)}
        onNew={startNew} onSearch={() => setSearchOpen(true)} onSelect={selectChat} locale={locale} copy={copy} />
      <main className="main-panel">
        <header className="topbar">
          <button type="button" className="icon-button open-nav" aria-label={copy.openNavigation} aria-expanded={navOpen} onClick={() => setNavOpen(true)}><Menu size={21} /></button>
          <div className="crumb"><span>{copy.workspace}</span><ChevronRight size={14} /><strong>{current?.title ?? copy.newTaskTitle}</strong></div>
          <button type="button" className="language-toggle" aria-label={copy.switchLabel} title={copy.switchLabel}
            onClick={() => setLocale(locale === defaultLocale ? "en" : defaultLocale)}><Languages size={16} /><span>{copy.switchText}</span></button>
          <button type="button" className="icon-button top-search" onClick={() => setSearchOpen(true)} aria-label={copy.search} title={copy.search}><Search size={18} /></button>
        </header>
        {storageError && <p role="status" className="storage-notice">{copy.errors.storage}</p>}
        {current ? (
          <div className="chat-view">
            <div className="messages" aria-label={copy.chatContent}>
              <div className="message-column">
                {current.messages.map((message) => message.role === "user" ? (
                  <div className="user-turn" key={message.id}><p>{message.text}</p></div>
                ) : (
                  <div className="assistant-turn" key={message.id}>
                    <span className="assistant-mark"><Sparkles size={16} strokeWidth={1.8} /></span>
                    <div className="assistant-content">{message.text
                      ? <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.text}</ReactMarkdown>
                      : <span className="generating-label" role="status">{copy.generating}</span>}</div>
                  </div>
                ))}
                {current.error && <p className="chat-notice" role="status">{Object.hasOwn(copy.errors, current.error) ? copy.errors[current.error] : copy.errors.sendFailed}</p>}
                <div ref={bottomRef} />
              </div>
            </div>
            <div className="chat-compose">{composer}</div>
          </div>
        ) : (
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
                    <button type="button" className="starter" key={title} onClick={() => useStarter(prompt)}>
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
      {searchOpen && <SearchDialog chats={sortedChats} onClose={() => setSearchOpen(false)} onSelect={selectChat} locale={locale} copy={copy} />}
    </div>
  );
}
