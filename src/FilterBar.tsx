// Status chips above the list and the glyph legend behind its "?" chip.
// The chips let the user jump to every thread in one state without scanning
// the whole list; the legend teaches the new colors in place.
import { type ReactNode, useState } from "react";
import {
  ROLLUP_KINDS,
  STATUS_LABEL,
  STATUS_PRIORITY,
  type StatusFilter,
  type StatusKind,
} from "./model.ts";
import { ORIGIN_STYLE, OriginGlyph } from "./OriginGlyph.tsx";
import { ORIGIN_LABEL, STORED_ORIGIN_KINDS } from "./origin.ts";
import { StatusGlyph } from "./StatusGlyph.tsx";
import { cx, FOCUS_RING } from "./ui.ts";

/** Status chips that narrow the list to one state, plus the glyph legend. */
export function FilterBar({
  counts,
  filter,
  onChange,
}: {
  counts: ReadonlyMap<StatusKind, number>;
  filter: StatusFilter;
  onChange: (filter: StatusFilter) => void;
}) {
  // The selected chip stays even at zero, so the user can see and clear it.
  const present = ROLLUP_KINDS.filter((kind) => (counts.get(kind) ?? 0) > 0 || kind === filter);
  const [showLegend, setShowLegend] = useState(false);
  return (
    <>
      {/* A plain group of toggle buttons, each its own Tab stop; a toolbar
          role would promise arrow-key focus this bar does not have. */}
      <fieldset
        aria-label="Filter threads by status"
        className="m-0 flex min-w-0 flex-wrap items-center gap-1 border-0 px-1 pt-1 pb-1"
      >
        <FilterChip active={filter === "all"} onClick={() => onChange("all")} label="All threads">
          All
        </FilterChip>
        {present.map((kind) => (
          <FilterChip
            key={kind}
            active={filter === kind}
            onClick={() => onChange(filter === kind ? "all" : kind)}
            label={`${STATUS_LABEL[kind]}: ${counts.get(kind) ?? 0}`}
          >
            <StatusGlyph kind={kind} className="scale-90" />
            <span className="tabular-nums">{counts.get(kind) ?? 0}</span>
          </FilterChip>
        ))}
        <button
          type="button"
          aria-expanded={showLegend}
          aria-label="What the status and origin cues mean"
          title="What the status and origin cues mean"
          onClick={() => setShowLegend((open) => !open)}
          className={cx(
            "ml-auto inline-flex size-6 items-center justify-center rounded-full text-xs text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground aria-expanded:bg-sidebar-accent",
            FOCUS_RING,
          )}
        >
          ?
        </button>
      </fieldset>
      {showLegend ? <StatusLegend /> : null}
    </>
  );
}

function FilterChip({
  active,
  onClick,
  label,
  children,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cx(
        "inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs",
        FOCUS_RING,
        active
          ? "border-sidebar-foreground/30 bg-sidebar-accent text-sidebar-accent-foreground"
          : "border-transparent text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground",
      )}
    >
      {children}
    </button>
  );
}

/** Key to every glyph and non-user row tint, in attention order. */
function StatusLegend() {
  return (
    <div className="mx-1 mb-1 rounded-md border border-sidebar-border px-2 py-1.5 text-xs text-muted-foreground">
      <ul aria-label="Status colors" className="grid grid-cols-2 gap-x-2 gap-y-1">
        {STATUS_PRIORITY.map((kind) => (
          <li key={kind} className="flex items-center gap-1.5">
            <StatusGlyph kind={kind} />
            <span className="truncate">{STATUS_LABEL[kind]}</span>
          </li>
        ))}
      </ul>
      <ul
        aria-label="Thread origins"
        className="mt-1.5 grid grid-cols-2 gap-x-2 gap-y-1 border-t border-sidebar-border pt-1.5"
      >
        {STORED_ORIGIN_KINDS.map((kind) => (
          <li key={kind} className="flex items-center gap-1.5">
            <span
              className={cx(
                "inline-flex size-4 shrink-0 items-center justify-center rounded border border-sidebar-border",
                ORIGIN_STYLE[kind].tint,
              )}
            >
              <OriginGlyph origin={kind} />
            </span>
            <span className="truncate">{ORIGIN_LABEL[kind]}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
