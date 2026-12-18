import { getWindowStorage, safeStorageSetItem } from "@/lib/browser-storage";
import { isPortfolioHolding, migratePortfolioIds, type PortfolioHolding } from "@/lib/portfolio-codec";

const KEY = "pharos:portfolio";
const CHANGE_EVENT = `pharos-storage:${KEY}`;
export type PortfolioEdit = (previous: PortfolioHolding[]) => PortfolioHolding[];
export type PortfolioChange = { previous: PortfolioHolding[]; next: PortfolioHolding[] };

// The raw string doubles as a stable React snapshot and a revision. Only a
// successful getItem can report a missing key (null).
export function readPortfolioRevision(): string | null | undefined {
  try {
    return getWindowStorage("local")?.getItem(KEY);
  } catch {
    return undefined;
  }
}

export function decodePortfolioRevision(raw: string | null | undefined): {
  status: "missing" | "valid" | "invalid" | "unreadable";
  holdings: PortfolioHolding[];
} {
  if (raw === undefined) return { status: "unreadable", holdings: [] };
  if (raw === null) return { status: "missing", holdings: [] };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const holdings = migratePortfolioIds(parsed.filter(isPortfolioHolding));
      if (parsed.length === 0 || holdings.length > 0) return { status: "valid", holdings };
    }
  } catch {
    // Leave malformed data untouched.
  }
  return { status: "invalid", holdings: [] };
}

export function subscribePortfolio(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGE_EVENT, listener);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGE_EVENT, listener);
  };
}

export async function resetInvalidPortfolio(revision: string): Promise<boolean> {
  const reset = () => decodePortfolioRevision(revision).status === "invalid"
    && readPortfolioRevision() === revision && safeStorageSetItem(getWindowStorage("local"), KEY, "[]");
  try {
    return navigator.locks ? await navigator.locks.request(KEY, reset) : reset();
  } catch {
    return false;
  } finally {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }
}

function commitEdit(edit: PortfolioEdit): PortfolioChange | null {
  // Without Web Locks the final check narrows the race but cannot make
  // localStorage atomic. Reapply only the requested operation on conflict.
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = readPortfolioRevision();
    const { status, holdings } = decodePortfolioRevision(raw);
    if (status === "invalid" || status === "unreadable") break;
    const next = edit(holdings);
    if (next === holdings) break;
    const encoded = JSON.stringify(next);
    if (encoded === raw) break;
    const current = readPortfolioRevision();
    if (current === undefined) break;
    if (current !== raw) continue;
    return safeStorageSetItem(getWindowStorage("local"), KEY, encoded) ? { previous: holdings, next } : null;
  }
  return null;
}

export async function mutatePortfolio(edit: PortfolioEdit): Promise<PortfolioChange | null> {
  try {
    if (!navigator.locks) return commitEdit(edit);
    return await navigator.locks.request(KEY, () => commitEdit(edit));
  } catch {
    return null;
  } finally {
    // Re-read storage even after a failed or skipped edit.
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }
}
