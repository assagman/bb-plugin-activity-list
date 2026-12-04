// Creator-origin presentation tokens and tiny decorative icon rendered on
// non-user rows and in the legend so agent-spawned and automation threads stay
// recognizable even when active or highlighted by an urgent status accent.
import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import type { StoredThreadOrigin } from "./origin.ts";
import { cx } from "./ui.ts";

/** Theme-token tint, icon name, and icon ink per non-user thread origin. */
export const ORIGIN_STYLE: Readonly<
  Record<
    StoredThreadOrigin,
    { readonly tint: string; readonly icon: string; readonly tone: string }
  >
> = {
  agent: {
    tint: "bg-file-accent/12",
    icon: "Bot",
    tone: "text-file-accent/80",
  },
  automation: {
    tint: "bg-warning/12",
    icon: "Repeat",
    tone: "text-warning-text/80",
  },
};

/** Small decorative theme-tinted icon naming a non-user thread's creator (Bot or Repeat). */
export function OriginGlyph({ origin }: { origin: StoredThreadOrigin }) {
  const { icon, tone } = ORIGIN_STYLE[origin];
  return (
    <span
      aria-hidden
      className={cx("pointer-events-none inline-flex shrink-0 items-center justify-center", tone)}
    >
      <Icon name={icon} aria-hidden className="size-3" />
    </span>
  );
}
