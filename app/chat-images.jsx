"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, ImagePlus, Maximize, Minus, Plus, RotateCw, X } from "lucide-react";
import { chatImageTypes } from "../src/workbench/chat/image-limits.js";

const historyUrl = (id) => `/api/workbench/chat-images/${id}`;
const clamp = (value, bound) => Math.max(-bound, Math.min(bound, value));

// File downloads are attachments. Only expose PNG/JPEG snapshots to the viewer.
async function imageFile(url, name, signal) {
  const response = await fetch(url, { signal, cache: "no-store" });
  if (!response.ok) throw new Error(response.status === 413 ? "chatImageTooLarge" : "unavailable");
  const blob = await response.blob();
  const bytes = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  const type = [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v) ? "image/png" :
    [255, 216, 255].every((v, i) => bytes[i] === v) ? "image/jpeg" : null;
  if (!type || (chatImageTypes.includes(blob.type) && type !== blob.type)) throw new Error("invalidChatImage");
  const file = new File([blob], name.split("/").at(-1), { type });
  const digest = response.headers.get("X-Image-SHA256");
  const { pathname, searchParams } = new URL(url, window.location.origin);
  if (pathname.startsWith("/api/workbench/chat-images/")) {
    file.reference = { kind: "history", id: pathname.split("/").at(-1) };
  } else if (digest && pathname === "/api/workbench/files") {
    file.reference = { kind: "workspace", path: searchParams.get("name"), sha256: digest };
  } else if (digest && pathname.startsWith("/api/projects/")) {
    file.reference = { kind: "project", projectId: pathname.split("/")[3], path: searchParams.get("path"), sha256: digest };
  }
  return file;
}

function useSnapshot({ name, file, url, id }, attempt) {
  const [snapshot, setSnapshot] = useState(null);
  const source = file ?? url ?? historyUrl(id);
  useEffect(() => {
    const controller = new AbortController();
    let src;
    async function load() {
      try {
        const data = file ?? await imageFile(source, name, controller.signal);
        if (controller.signal.aborted) return;
        src = URL.createObjectURL(data);
        setSnapshot({ source, attempt, src, file: data });
      } catch (error) {
        if (!controller.signal.aborted) setSnapshot({ source, attempt, error: error.message });
      }
    }
    load();
    return () => {
      controller.abort();
      if (src) URL.revokeObjectURL(src);
    };
  }, [source, name, file, attempt]);
  return snapshot?.source === source && snapshot.attempt === attempt ? snapshot : {};
}

function ImageStatus({ copy, error, retry }) {
  return error ? <div className="image-status" role="status">
    {error === "chatImageTooLarge" ? copy.errors.chatImageTooLarge : copy.imageFailed}
    <button type="button" className="artifact-action" onClick={retry}><RotateCw size={15} />{copy.retryImage}</button>
  </div> : <span className="image-status" role="status">{copy.imageLoading}</span>;
}

function gesture(points) {
  const [a, b = a] = points.values();
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) };
}

function ImageStage({ image, copy, onUse, disabled, close }) {
  const stage = useRef(null);
  const pointers = useRef(new Map());
  const [attempt, setAttempt] = useState(0);
  const { src, file, error } = useSnapshot(image, attempt);
  const [failed, setFailed] = useState(false);
  const [size, setSize] = useState(null);
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
  const [fit, setFit] = useState(1);
  const { scale, x, y } = view;

  useLayoutEffect(() => {
    if (!size) return;
    function reset() {
      const { width, height } = stage.current.getBoundingClientRect();
      const ratio = Math.min(width / size.width, height / size.height, 1);
      if (!ratio) return;
      setFit(ratio);
      setView({ scale: ratio, x: 0, y: 0 });
    }
    reset();
    const observer = new ResizeObserver(reset);
    observer.observe(stage.current);
    return () => observer.disconnect();
  }, [size]);

  function move(factor, from = { x: 0, y: 0 }, to = from) {
    if (!size) return;
    const { width, height } = stage.current.getBoundingClientRect();
    setView((prior) => {
      const next = Math.max(fit, Math.min(8, prior.scale * factor));
      const ratio = next / prior.scale;
      return {
        scale: next,
        x: clamp(to.x + (prior.x - from.x) * ratio, Math.max(0, (size.width * next - width) / 2)),
        y: clamp(to.y + (prior.y - from.y) * ratio, Math.max(0, (size.height * next - height) / 2)),
      };
    });
  }
  function point(event) {
    const box = stage.current.getBoundingClientRect();
    return { x: event.clientX - box.left - box.width / 2, y: event.clientY - box.top - box.height / 2 };
  }
  function drag(event) {
    const points = pointers.current;
    if (!points.has(event.pointerId)) return;
    const before = gesture(points);
    points.set(event.pointerId, point(event));
    const after = gesture(points);
    move(before.distance ? after.distance / before.distance : 1, before, after);
  }
  return <>
    <div className="image-stage" ref={stage} data-zoomed={scale > fit}
      onWheel={(event) => move(event.deltaY > 0 ? 0.8 : 1.25, point(event))}
      onDoubleClick={(event) => move(scale > fit ? fit / scale : Math.max(2, 1 / fit), point(event))}
      onPointerDown={(event) => {
        if (!size || event.button !== 0 || pointers.current.size >= 2) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        pointers.current.set(event.pointerId, point(event));
      }} onPointerMove={drag} onLostPointerCapture={(event) => pointers.current.delete(event.pointerId)}>
      {src && !failed && <img src={src} alt={image.name} draggable={false}
        style={{ visibility: size ? "visible" : "hidden", transform: `translate(${x}px, ${y}px) scale(${scale})` }}
        onLoad={({ currentTarget }) => setSize({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })}
        onError={() => setFailed(true)} />}
      {!size && <ImageStatus copy={copy} error={error || failed} retry={() => {
        setFailed(false);
        setAttempt((value) => value + 1);
      }} />}
    </div>
    <div className="image-controls">
      <button type="button" className="icon-button" aria-label={copy.zoomOut} disabled={!size || scale <= fit}
        onClick={() => move(0.8)}><Minus size={17} /></button>
      <output>{size ? Math.max(1, Math.round(scale * 100)) + "%" : "–"}</output>
      <button type="button" className="icon-button" aria-label={copy.zoomIn} disabled={!size || scale >= 8}
        onClick={() => move(1.25)}><Plus size={17} /></button>
      <button type="button" className="icon-button" title={copy.originalSize} aria-label={copy.originalSize}
        disabled={!size} onClick={() => move(1 / scale)}>1:1</button>
      <button type="button" className="icon-button" title={copy.fitImage} aria-label={copy.fitImage}
        disabled={!size} onClick={() => move(fit / scale)}><Maximize size={16} /></button>
      {onUse && <button type="button" className="artifact-action" disabled={!size || disabled}
        onClick={() => { close(); onUse(file); }}><ImagePlus size={16} />{copy.useImage}</button>}
    </div>
  </>;
}

export function ImagePreview({ images, initial = 0, copy, onClose, onUse, disabled }) {
  const dialog = useRef(null);
  const [index, setIndex] = useState(initial);
  const image = images[index];
  useEffect(() => { dialog.current.showModal(); }, []);
  const step = (delta) => setIndex((value) => (value + delta + images.length) % images.length);
  const close = () => dialog.current.close();
  return <dialog ref={dialog} className="search-dialog chat-image-preview" aria-label={image.name}
    onClose={onClose} onClick={(event) => { if (event.target === event.currentTarget) close(); }}
    onKeyDown={(event) => {
      event.stopPropagation();
      if (event.key === "ArrowLeft") step(-1);
      if (event.key === "ArrowRight") step(1);
    }}>
    <div className="dialog-field">
      <strong title={image.path || image.name}>{image.path ? `${image.scope === "project" ? copy.imageProject : copy.files} · ${image.path}` : image.name}</strong>
      {images.length > 1 && <div className="image-navigation">
        <button type="button" className="icon-button" aria-label={copy.previousImage} onClick={() => step(-1)}><ChevronLeft size={18} /></button>
        <span aria-live="polite">{index + 1} / {images.length}</span>
        <button type="button" className="icon-button" aria-label={copy.nextImage} onClick={() => step(1)}><ChevronRight size={18} /></button>
      </div>}
      <button type="button" className="icon-button dialog-close" aria-label={copy.closeImage} onClick={close}><X size={19} /></button>
    </div>
    <ImageStage key={image.id ?? image.url} {...{ image, copy, onUse, disabled, close }} />
  </dialog>;
}

function Thumbnail({ image, copy, onOpen }) {
  const { file, name, id } = image;
  const [local, setLocal] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState("loading");
  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setLocal(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  const src = file ? local : historyUrl(id) + "?thumbnail";
  const failed = status === "error";
  return <button type="button" className="chat-image-thumbnail" aria-busy={status === "loading"}
    aria-label={failed ? copy.retryImage + " " + name : copy.previewImage(name)} title={failed ? copy.imageFailed : image.path || name}
    onClick={() => {
      if (!failed) return onOpen();
      setStatus("loading");
      setAttempt((value) => value + 1);
    }}>
    {failed ? <><RotateCw size={15} />{copy.retryImage}</> : <>
      {status === "loading" && <span>{copy.imageLoading}</span>}
      {src && <img key={attempt} src={src} alt="" loading={file || attempt ? "eager" : "lazy"}
        onLoad={() => setStatus("ready")} onError={() => setStatus("error")} />}
    </>}
  </button>;
}

export function ChatImages({ images, copy, onRemove, disabled, onUse }) {
  const [index, setIndex] = useState(null);
  if (!images?.length) return null;
  return <>
    <ul className="chat-images" aria-label={copy.chatImages}>
      {images.map((image, i) => <li className="chat-image" key={image.id}>
        <Thumbnail image={image} copy={copy} onOpen={() => setIndex(i)} />
        {onRemove && <button type="button" className="chat-image-remove" aria-label={copy.removeImage(image.name)}
          onClick={() => onRemove(image.id)} disabled={disabled}><X size={14} /></button>}
      </li>)}
    </ul>
    {index !== null && images[index] && <ImagePreview {...{ images, copy, onUse, disabled }}
      initial={index} onClose={() => setIndex(null)} />}
  </>;
}

export function ProjectImage({ url, name, copy, onUse, disabled }) {
  const [attempt, setAttempt] = useState(0);
  const { src, file, error } = useSnapshot({ url, name }, attempt);
  const [status, setStatus] = useState("loading");
  const [open, setOpen] = useState(false);
  return <>
    <div className="project-image">
      {src && status !== "failed" && <button type="button" aria-label={copy.previewImage(name)} onClick={() => setOpen(true)}>
        <img src={src} alt={name} onLoad={() => setStatus("ready")} onError={() => setStatus("failed")} /></button>}
      {status !== "ready" && <ImageStatus copy={copy} error={error || status === "failed"} retry={() => {
        setStatus("loading");
        setAttempt((value) => value + 1);
      }} />}
    </div>
    {status === "ready" && <div className="artifact-actions">
      <a className="artifact-action" download={name} href={src}>{copy.downloadImage}</a>
      {onUse && <button type="button" className="artifact-action" disabled={disabled} onClick={() => onUse(file)}>
        <ImagePlus size={16} />{copy.useImage}</button>}
    </div>}
    {open && <ImagePreview images={[{ file, name, id: url }]} {...{ copy, onUse, disabled }} onClose={() => setOpen(false)} />}
  </>;
}
