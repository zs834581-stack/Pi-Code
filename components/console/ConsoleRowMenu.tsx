"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Small in-component "..." menu for console rows (Mission Control cards and
 * group-chat list items). It uses a local popover instead of the global
 * session context-menu so it does not need a session id or the desktop menu
 * bridge. Clicking outside, Escape, or choosing an item closes it; the trigger
 * click never bubbles to the row's own click handler.
 */
export function ConsoleRowMenu({
  label,
  className,
  children,
}: {
  /** Accessible label / tooltip for the "..." trigger. */
  label: string;
  /** Extra classes on the wrapper (e.g. to hover-reveal the trigger). */
  className?: string;
  /** Menu items; use ConsoleRowMenuDanger for a destructive action. */
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className={`console-row-menu${className ? ` ${className}` : ""}`}>
      <button
        type="button"
        className="console-row-menu-trigger"
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((value) => !value);
        }}
      >
        <span className="console-row-menu-dots" aria-hidden="true" />
      </button>
      {open && (
        <div
          className="console-row-menu-popover"
          role="menu"
          onClick={(event) => {
            event.stopPropagation();
            // Item handlers run first (they are the event target); close the
            // menu once any menuitem was chosen.
            if ((event.target as HTMLElement).closest('[role="menuitem"]')) setOpen(false);
          }}
        >
          {children}
        </div>
      )}
    </div>
  );
}

/** A menu item. Non-danger by default; destructive items pass danger. */
export function ConsoleRowMenuItem({
  label,
  onSelect,
  danger = false,
  disabled = false,
}: {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      className={`console-row-menu-item${danger ? " is-danger" : ""}`}
      disabled={disabled}
      onClick={() => {
        // Let the click bubble to ConsoleRowMenu's popover, which closes it.
        // The popover stops propagation there, so the row handler stays out.
        onSelect();
      }}
    >
      {label}
    </button>
  );
}
