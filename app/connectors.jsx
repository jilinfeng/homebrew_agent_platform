"use client";

import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft, ArrowUpRight, BookOpen, ChevronRight, CodeXml, Info, MessageCirclePlus, Search, ShieldCheck,
} from "lucide-react";

const endpoint = "/api/capabilities/context7";

function ConnectorIdentity({ copy, status }) {
  return <header className="connector-identity">
    <span className="connector-mark" aria-hidden="true">C7</span>
    <div><h2>Context7</h2><span>{copy.category}</span></div>
    <span className="connector-status" data-state={status}>{copy.connectorStates[status]}</span>
  </header>;
}

function Manage({ connection, copy }) {
  return connection.manageUrl && <a className="connector-action" href={connection.manageUrl}>
    {connection.status === "missing" ? copy.setup : copy.manage}<ArrowUpRight size={15} />
  </a>;
}

function ConnectorDetails({ copy, connection, status, onBack, onTest, onUse, failure }) {
  const hints = copy.connectorHints[status];
  const tools = [Search, BookOpen];
  return <div className="connector-details">
    <button type="button" className="connector-action connector-back" onClick={onBack} autoFocus>
      <ArrowLeft size={16} />{copy.back}
    </button>
    <article className="connector-surface">
      <ConnectorIdentity copy={copy} status={status} />
      <p>{copy.contextDescription}</p>
      <div className="connector-actions">
        {connection.enabled && <button type="button" className="automation-button connector-test"
          disabled={status === "testing"} onClick={onTest}>
          {status === "failed" ? copy.retry : copy.checkConnection}
        </button>}
        {hints && !connection.manageUrl && <span className="connector-hint"><Info size={15} />{hints}</span>}
        <Manage connection={connection} copy={copy} />
      </div>
      <div role="status" className="connector-result" data-state={status}>
        {status === "testing" ? copy.testing : status === "verified" ? copy.connected : failure && (copy.errors[failure] || copy.capabilityError)}
      </div>

      <section>
        <h3>{copy.abilities}</h3>
        <div className="connector-functions">
          {copy.connectorTools.map(([title, description], i) => {
            const Icon = tools[i];
            return <div key={i}><Icon size={18} /><div><strong>{title}</strong><p>{description}</p></div></div>;
          })}
        </div>
      </section>

      <section>
        <h3>{copy.examples}</h3>
        {copy.prompts.map((prompt, index) => connection.enabled && !failure ?
          <button type="button" key={index} disabled={!onUse || status === "testing"} className="connector-example" onClick={() => onUse(prompt)}>
            {prompt}<ArrowUpRight size={17} />
          </button> : <p key={index} className="connector-example">{prompt}</p>)}
      </section>

      <section>
        <h3>{copy.permissions}</h3>
        <dl className="connector-meta">
          <div><dt>{copy.access}</dt><dd>{copy.readOnly}</dd></div>
          <div><dt>{copy.useScope}</dt><dd>{copy.thisWorkspace}</dd></div>
          <div><dt>{copy.managed}</dt><dd>{copy.admin}</dd></div>
        </dl>
        <p className="connector-hint"><ShieldCheck size={16} />{copy.dataNotice}</p>
      </section>

      <details>
        <summary>{copy.technical}</summary>
        <dl className="connector-meta">
          <div><dt>{copy.protocol}</dt><dd>MCP</dd></div>
          <div><dt>{copy.address}</dt><dd>{connection.endpoint}</dd></div>
          <div><dt>{copy.tools}</dt><dd>{connection.tools.map((tool) => <code key={tool}>{tool}</code>)}</dd></div>
        </dl>
      </details>
    </article>
  </div>;
}

export default function Connectors({ api, copy, onUse }) {
  const [connection, setConnection] = useState(null);
  const [detail, setDetail] = useState(false);
  const [test, setTest] = useState(null);
  const [revision, setRevision] = useState(0);
  const cardButton = useRef(null);
  const checking = useRef(null);

  useEffect(() => {
    const controller = new AbortController();
    api(endpoint, { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) setConnection(value);
    }, () => { if (!controller.signal.aborted) setConnection(false); });
    return () => {
      controller.abort();
      checking.current?.abort();
    };
  }, [api, revision]);

  async function check() {
    if (checking.current) return;
    const controller = new AbortController();
    checking.current = controller;
    setTest({ status: "testing" });
    try {
      await api(endpoint + "/check", { data: {}, signal: controller.signal });
      setTest({ status: "verified" });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error.message === "connectionDisabled") {
        setTest(null);
        setConnection(null);
        setRevision((r) => r + 1);
      } else setTest({ status: "failed", error: error.message });
    } finally {
      checking.current = null;
    }
  }

  function back() {
    setDetail(false);
    requestAnimationFrame(() => cardButton.current?.focus());
  }

  if (connection === null) return <p className="automation-empty" role="status">{copy.loading}</p>;
  if (!connection) return <div role="alert"><p>{copy.capabilityError}</p>
    <button type="button" className="automation-button" onClick={() => {
      setConnection(null);
      setRevision((r) => r + 1);
    }}>{copy.reload}</button></div>;
  const status = test?.status ?? connection.status;
  if (detail) return <ConnectorDetails copy={copy} connection={connection} status={status}
    failure={test?.error} onUse={onUse} onTest={check} onBack={back} />;

  return <>
    <p className="connector-intro">{copy.connectorIntro}</p>
    <div className="connector-grid">
      <article className="connector-surface connector-card">
        <ConnectorIdentity copy={copy} status={status} />
        <p>{copy.contextDescription}</p>
        <div className="connector-labels">
          <span><CodeXml size={14} />{copy.development}</span>
          <span><ShieldCheck size={14} />{copy.readOnly}</span>
        </div>
        <footer>
          {connection.enabled ? <>
            <span>{connection.tools.length} {copy.capabilityCount}</span>
            {status === "failed" ? <button type="button" className="automation-button connector-use" onClick={check}>{copy.retry}</button>
              : <button type="button" className="automation-primary connector-use" onClick={() => onUse(copy.prompts[0])} disabled={!onUse || status === "testing"}>
              <MessageCirclePlus size={16} />{copy.useInChat}
            </button>}
          </> : connection.manageUrl ? <Manage copy={copy} connection={connection} />
            : <span className="connector-hint"><Info size={15} />{copy.connectorHints[status]}</span>}
          <button type="button" ref={cardButton} className="connector-action connector-open" aria-label={copy.details + " · Context7"}
            onClick={() => setDetail(true)}>{copy.details}<ChevronRight size={16} /></button>
        </footer>
      </article>
    </div>
  </>;
}
