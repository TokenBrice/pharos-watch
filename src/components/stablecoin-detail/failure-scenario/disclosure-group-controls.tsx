"use client";

const CONTROL_CLASS =
  "pharos-focus-ring inline-flex min-h-8 items-center rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground";

/**
 * Lightweight Expand all / Collapse all controls for server-rendered `<details>`
 * groups (such as defender rows on the failure scenario dossier), avoiding
 * client-side serialization of the group's prose payload.
 */
export function DisclosureGroupControls({ containerId }: { containerId: string }) {
  const setAllOpen = (open: boolean) => {
    document
      .getElementById(containerId)
      ?.querySelectorAll<HTMLDetailsElement>("details[data-dossier-row]")
      .forEach((details) => {
        details.open = open;
      });
  };
  return (
    <div className="flex items-center gap-1">
      <button type="button" onClick={() => setAllOpen(true)} className={CONTROL_CLASS}>
        Expand all
      </button>
      <span aria-hidden="true" className="text-muted-foreground">·</span>
      <button type="button" onClick={() => setAllOpen(false)} className={CONTROL_CLASS}>
        Collapse all
      </button>
    </div>
  );
}
