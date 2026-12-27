import fs from "node:fs";
import path from "node:path";
import { workerData } from "node:worker_threads";
import { STABLECOIN_STATUS_VALUES } from "../../../shared/types/stablecoin-taxonomy.ts";

export const COIN_DATA_DIR = path.resolve("shared/data/stablecoins/coins");

export function readCheckedInCoin(id) {
  return checkedInInventory().get(id) ?? null;
}

export function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

// All sentinels use this same projection. A bad row invalidates the inventory instead
// of silently shrinking the active set or dropping a NAV/inactive-profile assertion.
function loadInventory(dir) {
  const inventory = new Map();
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".json"))) {
    const coin = readJsonFile(path.join(dir, file));
    if (!coin || typeof coin.id !== "string" || !coin.id.trim() || file !== `${coin.id}.json`
      || (coin.status !== undefined && !STABLECOIN_STATUS_VALUES.includes(coin.status))
      || (coin.flags?.navToken !== undefined && typeof coin.flags.navToken !== "boolean")
      || (coin.contracts !== undefined && (!Array.isArray(coin.contracts)
        || coin.contracts.some((row) => typeof row?.address !== "string" || !row.address.trim())))) {
      throw new Error(`Invalid SEO inventory row: ${file}`);
    }
    inventory.set(coin.id, { status: coin.status ?? "active", navToken: coin.flags?.navToken === true, contracts: coin.contracts });
  }
  if (dir === COIN_DATA_DIR) {
    const ids = readJsonFile(path.join(dir, "../canonical-order.json"));
    if (!Array.isArray(ids) || !ids.length || ids.length !== inventory.size
      || new Set(ids).size !== ids.length || ids.some((id) => !inventory.has(id))) {
      throw new Error("SEO coin inventory does not match canonical order membership");
    }
  }
  return inventory;
}

let inventory = workerData?.kind === "pharos-seo-page-records" ? workerData.coinInventory : undefined;
export function checkedInInventory() {
  return inventory ??= loadInventory(COIN_DATA_DIR);
}

export function readActiveStablecoinIds(coinDataDir = COIN_DATA_DIR) {
  let rows;
  try {
    rows = coinDataDir === COIN_DATA_DIR ? checkedInInventory() : loadInventory(coinDataDir);
  } catch {
    return null;
  }
  const ids = new Set([...rows].filter(([, coin]) => coin.status === "active").map(([id]) => id));
  return ids.size > 0 ? ids : null;
}

export function buildStablecoinHref(id) {
  return `/stablecoin/${encodeURIComponent(id)}/`;
}
