"use client";

import { useEffect, useRef, useState } from "react";
import { Download, Eye, FileText, Link2, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

const labels = {
  "zh-CN": {
    files: "产物", preview: "预览", download: "下载", copy: "复制链接", copied: "已复制",
    close: "关闭预览", loading: "正在加载预览…", error: "暂时无法打开该文件。",
    csvPartial: "当前仅显示部分内容，下载可查看完整文件。", csvEmpty: "没有可预览的行。",
  },
  en: {
    files: "Artifacts", preview: "Preview", download: "Download", copy: "Copy link", copied: "Copied",
    close: "Close preview", loading: "Loading preview…", error: "This file could not be opened.",
    csvPartial: "Showing part of the file. Download it for the full contents.", csvEmpty: "There are no rows to preview.",
  },
};

const endpoint = (id) => `/api/workbench/artifacts/${encodeURIComponent(id)}`;

function DownloadLink({ id, copy }) {
  return <a className="artifact-action" href={`${endpoint(id)}/download`} download><Download size={15} />{copy.download}</a>;
}

function CopyLink({ id, copy }) {
  const [state, setState] = useState("");
  const address = `/?artifact=${encodeURIComponent(id)}`;
  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(new URL(address, location.origin).href);
      setState("copied");
    } catch {
      setState("select");
    }
  }
  if (state === "select") {
    return <input className="artifact-address" aria-label={copy.copy} readOnly autoFocus
      value={new URL(address, location.origin).href} onFocus={(event) => event.currentTarget.select()} />;
  }
  return <button className="artifact-action" type="button" onClick={copyAddress}>
    <Link2 size={15} /><span aria-live="polite">{state === "copied" ? copy.copied : copy.copy}</span>
  </button>;
}

export function ArtifactCards({ artifacts, locale, onPreview }) {
  const copy = labels[locale];
  return (
    <ul className="artifact-list" aria-label={copy.files}>
      {artifacts.map(({ id, name, format, size }) => (
        <li className="artifact-card" key={id}>
          <FileText size={20} aria-hidden="true" />
          <div className="artifact-file">
            <strong>{name}</strong>
            <small>{format.toUpperCase()} · {size < 1024 ? `${size} B` : `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(size / 1024)} KB`}</small>
          </div>
          <div className="artifact-actions">
            <button className="artifact-action" type="button" onClick={() => onPreview(id)}><Eye size={15} />{copy.preview}</button>
            <DownloadLink id={id} copy={copy} />
            <CopyLink id={id} copy={copy} />
          </div>
        </li>
      ))}
    </ul>
  );
}

function CSVPreview({ rows, truncated, copy }) {
  return (
    <>
      {truncated && <p className="artifact-preview-note">{copy.csvPartial}</p>}
      {rows.length ? (
        <div className="artifact-table-scroll" tabIndex={0}>
          <table className="artifact-table">
            <tbody>{rows.map((row, index) => (
              <tr key={index}>{row.map((cell, column) => <td key={column}>{cell}</td>)}</tr>
            ))}</tbody>
          </table>
        </div>
      ) : <p className="artifact-preview-note">{copy.csvEmpty}</p>}
    </>
  );
}

export function ArtifactDialog({ id, locale, api, onClose, markdownComponents }) {
  const copy = labels[locale];
  const dialog = useRef(null);
  const [detail, setDetail] = useState(null);
  const [preview, setPreview] = useState(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    api(endpoint(id), options).then(async (artifact) => {
      setDetail(artifact);
      if (artifact.format !== "html") setPreview(await api(`${endpoint(id)}/preview`, options));
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [api, id]);

  return (
    <dialog ref={dialog} className="search-dialog artifact-dialog" aria-labelledby="artifact-title"
      onCancel={onClose} onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <header className="dialog-field">
        <FileText size={19} aria-hidden="true" />
        <strong id="artifact-title">{detail?.name || copy.preview}</strong>
        <button className="icon-button dialog-close" type="button" onClick={onClose} aria-label={copy.close}><X size={19} /></button>
      </header>
      <div className="artifact-preview-body">
        {failed ? <p role="status">{copy.error}</p> : detail?.format === "html" ? (
          <iframe className="artifact-frame" title={detail.name} src={`${endpoint(id)}/preview`} sandbox="" referrerPolicy="no-referrer" />
        ) : !preview ? <p role="status">{copy.loading}</p> : detail.format === "csv" ? (
          <CSVPreview {...preview} copy={copy} />
        ) : detail.format === "md" ? (
          <div className="assistant-content">
            <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={markdownComponents}>{preview.content}</ReactMarkdown>
          </div>
        ) : <pre className="artifact-text">{preview.content}</pre>}
      </div>
      {detail && <footer className="artifact-dialog-footer artifact-actions"><DownloadLink id={id} copy={copy} /><CopyLink id={id} copy={copy} /></footer>}
    </dialog>
  );
}
