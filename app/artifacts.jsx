"use client";

import { useEffect, useState } from "react";
import { Download, Eye, FileText, Link2 } from "lucide-react";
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

export function FilePreview({ detail, preview, loading, failed, html, locale, markdownComponents }) {
  const copy = labels[locale];
  if (failed) return <p role="status">{copy.error}</p>;
  if (loading || (!preview && detail?.format !== "html")) return <p role="status">{copy.loading}</p>;
  if (detail.format === "html") return <iframe className="artifact-frame" title={detail.name} src={html} sandbox="" referrerPolicy="no-referrer" />;
  if (detail.format === "csv") return <CSVPreview {...preview} copy={copy} />;
  if (detail.format === "md") return <div className="assistant-content">
    <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={{
      ...markdownComponents,
      img: ({ alt }) => <span>{alt}</span>,
    }}>{preview.content}</ReactMarkdown>
  </div>;
  return <pre className="artifact-text">{preview.content}</pre>;
}

export function ArtifactPreview({ id, locale, api, markdownComponents, onUse }) {
  const copy = labels[locale];
  const [detail, setDetail] = useState(null);
  const [preview, setPreview] = useState(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    api(endpoint(id), options).then(async (artifact) => {
      if (!controller.signal.aborted) setDetail(artifact);
      if (artifact.format !== "html") {
        const data = await api(`${endpoint(id)}/preview`, options);
        if (!controller.signal.aborted) setPreview(data);
      }
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [api, id]);

  return (
    <section>
      {detail && <header className="drawer-file-heading">
        <strong>{detail.name}</strong>
        <small>{detail.format.toUpperCase()} · {detail.size} B · {detail.createdAt && new Date(detail.createdAt).toLocaleString(locale)}</small>
        {detail.runTitle && <small title={detail.runId}>{detail.runTitle}</small>}
        {detail.sourcePath && <small>{detail.sourcePath}</small>}
        {detail.sha256 && <code title={detail.sha256}>SHA-256 {detail.sha256}</code>}
      </header>}
      <div className="artifact-preview-body">
        <FilePreview detail={detail} preview={preview} failed={failed} html={`${endpoint(id)}/preview`}
          locale={locale} markdownComponents={markdownComponents} />
      </div>
      {detail && <footer className="artifact-dialog-footer artifact-actions"><DownloadLink id={id} copy={copy} /><CopyLink id={id} copy={copy} />
        {onUse && <button className="artifact-action" type="button" onClick={() => onUse(detail)}>
          {locale === "en" ? "Attach file" : "添加此文件"}</button>}
      </footer>}
    </section>
  );
}
