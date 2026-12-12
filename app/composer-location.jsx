"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, FolderOpen, HardDrive, PanelRightOpen } from "lucide-react";
import { projectCopy } from "./projects.jsx";
import { translations } from "./i18n.js";

export default function ComposerLocation({ locale, project, selection, onProject, onFiles, disabled }) {
  const id = useId();
  const trigger = useRef(null);
  const panel = useRef(null);
  const [open, setOpen] = useState(false);
  const projects = projectCopy[locale];
  const copy = translations[locale];
  const label = project ? project.name : selection?.loading ? projects.loading : projects.noProject;
  const options = selection && [{ id: "", name: projects.noProject }, ...selection.items];

  useEffect(() => {
    if (disabled && panel.current.matches(":popover-open")) panel.current.hidePopover();
  }, [disabled]);

  function choose(action) {
    panel.current.hidePopover();
    trigger.current.focus({ preventScroll: true });
    action();
  }

  return <>
    <button type="button" ref={trigger} popoverTarget={id} className="workbench-picker composer-location"
      aria-controls={id} aria-expanded={open} aria-label={projects.choose + " · " + label} title={label} disabled={disabled}
      onKeyDown={(event) => {
        if (!open && ["ArrowDown", "ArrowUp"].includes(event.key)) {
          event.preventDefault();
          panel.current.showPopover({ source: trigger.current });
        }
      }}>
      <FolderOpen size={14} /><span>{label}</span>
      <ChevronDown size={13} />
    </button>
    <div ref={panel} id={id} popover="auto" className="workbench-popover location-panel" role="group" aria-label={projects.choose}
      onToggle={(event) => {
        const shown = event.newState === "open";
        setOpen(shown);
        if (shown) {
          panel.current.scrollTop = 0;
          panel.current.querySelector("button")?.focus({ preventScroll: true });
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        const buttons = Array.from(panel.current.querySelectorAll("button"));
        const index = buttons.indexOf(document.activeElement);
        buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length].focus();
      }}>
      <button type="button" className="artifact-picker-item" onClick={() => choose(onFiles)}>
        <HardDrive size={16} /><span>{copy.files}</span><ChevronRight size={14} />
      </button>
      {selection ? <>
        <div className="location-heading">{projects.title}</div>
        {selection.error && <button type="button" className="artifact-picker-item" onClick={selection.retry}>{projects.retry}</button>}
        {options.map((item) => {
          const selected = item.id === (project?.id ?? "");
          return <button type="button" className="artifact-picker-item" key={item.id} aria-pressed={selected}
            onClick={() => choose(() => { if (!selected) selection.choose(item.id); })}>
            <FolderOpen size={16} /><span>{item.name}</span>{selected && <Check size={15} />}
          </button>;
        })}
      </> : project && <button type="button" className="artifact-picker-item" onClick={() => choose(onProject)}>
        <PanelRightOpen size={16} /><span>{projects.title}<small>{project.name}</small></span><ChevronRight size={14} />
      </button>}
    </div>
  </>;
}
