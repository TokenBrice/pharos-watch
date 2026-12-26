"use client";

import { useEffect, useState } from "react";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { getPegDeviationLevel } from "@shared/lib/classification";
import { readUnroundedPublishedDeviation } from "@/lib/current-peg";
import { usePegSummary } from "@/hooks/api-hooks";
import { getWindowStorage, readJsonStorageValue, safeStorageSetItem } from "@/lib/browser-storage";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";

const KEY = "pharos:portfolio:review:v1";
type Snapshot = { at: number; coins: Record<string, Record<string, string>> };

function decode(value: unknown): Snapshot | null {
  if (!value || typeof value !== "object" || !("at" in value) || typeof value.at !== "number"
    || !Number.isFinite(new Date(value.at).getTime()) || !("coins" in value) || !value.coins
    || typeof value.coins !== "object" || Array.isArray(value.coins)) return null;
  if (!Object.values(value.coins).every((row) => row && typeof row === "object"
    && Object.values(row).every((field) => typeof field === "string"))) return null;
  return value as Snapshot;
}

export function ReviewChanges({ ids, cards, dates, gradesReady }: {
  ids: readonly string[];
  cards: readonly { id: string; grade: string | null }[];
  dates: Record<string, string>;
  gradesReady: boolean;
}) {
  const { data, isLoading, error } = usePegSummary();
  const [saved, setSaved] = useState<Snapshot | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const refresh = () => setSaved(readJsonStorageValue(getWindowStorage("local"), KEY, decode, null));
    const onStorage = (event: StorageEvent) => {
      if (event.key === KEY || event.key === null) refresh();
    };
    const timer = window.setTimeout(refresh, 0);
    window.addEventListener("storage", onStorage);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const unavailable = !gradesReady || !data || !!error;
  const coins: Snapshot["coins"] = {};
  const changes: string[] = [];
  for (const id of ids) {
    const meta = CLIENT_TRACKED_META_BY_ID.get(id);
    const peg = data?.coins.find((coin) => coin.id === id);
    const { deviationBps } = readUnroundedPublishedDeviation(meta?.flags.pegCurrency, peg);
    const row = {
      status: meta ? meta.status ?? "active" : "unknown",
      grade: cards.find((card) => card.id === id)?.grade ?? "unrated",
      deviation: deviationBps == null ? "unknown" : getPegDeviationLevel(Math.abs(deviationBps)),
      depeg: !peg || meta?.flags.navToken || meta?.status === "frozen" ? "unknown" : peg.activeDepeg ? "open" : "closed",
      "GENIUS review": dates[id] ?? "unknown",
    };
    coins[id] = row;
    if (!saved) continue;
    const previous = saved.coins[id];
    const fields = previous ? Object.entries(row).filter(([key, value]) => previous[key] !== value)
      .map(([key, value]) => `${key} ${previous[key] ?? "unknown"} → ${value}`) : ["added"];
    if (fields.length) changes.push(`${id} · ${fields.join(", ")}`);
  }
  for (const id of Object.keys(saved?.coins ?? {})) {
    if (!coins[id]) changes.push(`${id} · removed`);
  }

  return (
    <DisclosurePanel
      variant="plain"
      className="border-y py-3 text-sm"
      summary={`Since my last review · ${isLoading ? "Loading" : unavailable ? "Data unavailable" : saved ? `${changes.length} changed` : "Set baseline"}`}
      summaryClassName="flex w-full items-center justify-between text-sm font-normal text-foreground"
      contentClassName="mt-0"
    >
      <p className="my-2 text-xs text-muted-foreground">
        {saved && new Date(saved.at).toLocaleString()} Saved in this browser only. Includes peg deviation band, grade, status, depeg and GENIUS review date.
      </p>
      {!unavailable && <ul className="space-y-1 font-mono text-xs">{changes.map((line) => <li key={line}>{line}</li>)}</ul>}
      <button type="button" className="pharos-control-pill mt-2" disabled={unavailable} onClick={() => {
        const snapshot = { at: Date.now(), coins };
        const ok = safeStorageSetItem(getWindowStorage("local"), KEY, JSON.stringify(snapshot));
        setFailed(!ok);
        if (ok) setSaved(snapshot);
      }}>Mark reviewed</button>
      {failed && <p role="alert">Could not save this review in browser storage.</p>}
    </DisclosurePanel>
  );
}
