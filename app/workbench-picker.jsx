"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";

export default function WorkbenchPicker({ label, name, value, defaultValue, options, onChange, disabled, icon, compactLabel, allowReselect, accented = false }) {
  const id = useId();
  const trigger = useRef(null);
  const panel = useRef(null);
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState(defaultValue);
  const firstEnabled = options.find((option) => !option.disabled);
  const selected = options.find((option) => option.value === (value ?? selection)) ?? firstEnabled ?? options[0];
  const unavailable = disabled || !firstEnabled;

  function rows() {
    return Array.from(panel.current.querySelectorAll('[role="option"]:not([aria-disabled="true"])'));
  }

  function close() {
    if (panel.current.matches(":popover-open")) panel.current.hidePopover();
  }

  function choose(option) {
    if (unavailable || option.disabled) return;
    if (allowReselect || option.value !== selected?.value) {
      if (value === undefined) setSelection(option.value);
      onChange?.(option.value);
    }
    close();
    trigger.current.focus();
  }

  function navigate(event) {
    if (event.nativeEvent.isComposing) return;
    const choices = rows();
    const index = choices.indexOf(document.activeElement);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      trigger.current.focus();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      choices[index]?.click();
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1 :
        Math.min(choices.length - 1, Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1)));
      choices[next]?.focus();
    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const key = event.key.toLocaleLowerCase();
      const ordered = [...choices.slice(index + 1), ...choices.slice(0, index + 1)];
      ordered.find((choice) => choice.dataset.label.toLocaleLowerCase().startsWith(key))?.focus();
    }
  }

  useEffect(() => {
    if (unavailable && panel.current.matches(":popover-open")) panel.current.hidePopover();
  }, [unavailable]);

  return <>
    <button ref={trigger} type="button" className={`workbench-picker${accented ? " is-accented" : ""}`}
      data-compact={compactLabel || undefined} aria-label={selected ? `${label} · ${selected.label}` : label} title={selected?.detail ?? selected?.label ?? label} aria-haspopup="listbox"
      aria-expanded={open} aria-controls={id} disabled={unavailable} popoverTarget={id}
      onKeyDown={(event) => {
        if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
          event.preventDefault();
          panel.current.showPopover({ source: trigger.current });
        }
      }}>
      {icon}<span>{selected?.label ?? label}</span><ChevronDown size={13} aria-hidden="true" />
    </button>
    {name && selected && !selected.disabled && <input type="hidden" name={name} value={selected.value} disabled={disabled} />}
    <div ref={panel} id={id} popover="auto" className="workbench-popover workbench-picker-options"
      role="listbox" aria-label={label} onKeyDown={navigate}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== trigger.current) close();
      }}
      onToggle={(event) => {
        const shown = event.newState === "open";
        setOpen(shown);
        if (shown) {
          const choices = rows();
          (choices.find((choice) => choice.getAttribute("aria-selected") === "true") ?? choices[0])?.focus();
        }
      }}>
      {options.map((option) => {
        const current = option.value === selected?.value;
        return <div key={option.value} className="workbench-picker-option" role="option" tabIndex={-1}
          aria-selected={current} aria-disabled={option.disabled || undefined} data-label={option.label} onClick={() => choose(option)}>
          <span>{option.label}{option.detail && <small>{option.detail}</small>}</span>
          {current && <Check size={15} aria-hidden="true" />}
        </div>;
      })}
    </div>
  </>;
}

export function WorkbenchPickerField({ label, className = "", children, ...props }) {
  return <div className={`workbench-picker-field ${className}`}>
    <span>{label}</span>
    <WorkbenchPicker label={label} {...props} />
    {children}
  </div>;
}
