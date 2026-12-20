import fs from "node:fs";
import path from "node:path";

export const COIN_DATA_DIR = path.resolve("shared/data/stablecoins/coins");

export function readCheckedInCoin(id) {
  return readJsonFile(path.join(COIN_DATA_DIR, `${id}.json`));
}

export function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/** Active registry membership from the checked-in per-coin sources, or null. */
export function readActiveStablecoinIds(coinDataDir = COIN_DATA_DIR) {
  let fileNames;
  try {
    fileNames = fs.readdirSync(coinDataDir).filter((name) => name.endsWith(".json"));
  } catch {
    return null;
  }
  const ids = new Set();
  for (const fileName of fileNames) {
    const coin = readJsonFile(path.join(coinDataDir, fileName));
    if (!coin || typeof coin.id !== "string") continue;
    if (coin.status == null || coin.status === "active") ids.add(coin.id);
  }
  return ids.size > 0 ? ids : null;
}

export function buildStablecoinHref(id) {
  return `/stablecoin/${encodeURIComponent(id)}/`;
}
