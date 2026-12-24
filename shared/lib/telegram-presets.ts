import type { PegCurrency } from "../types/core";

interface TelegramPresetDefinitionShape {
  label: string;
  description: string;
  category: "peg-leaders" | "market-cap";
  kind: "peg-top" | "market-cap";
  pegCurrency?: PegCurrency;
  excludePegCurrency?: PegCurrency;
  topN?: number;
  minMarketCapUsd?: number;
}

function leaderPreset<
  Id extends string, Title extends string, Subject extends string, Count extends number,
  const Filter extends { pegCurrency: PegCurrency } | { excludePegCurrency: PegCurrency },
>(id: Id, title: Title, subject: Subject, filter: Filter, topN: Count) {
  return {
    id,
    label: `${title} Top ${topN}`,
    description: `The ${topN} largest ${subject} stablecoins by market cap`,
    category: "peg-leaders",
    kind: "peg-top",
    ...filter,
    topN,
  } as const;
}

export const TELEGRAM_PRESET_DEFINITIONS = Object.freeze([
  leaderPreset("usd-top10", "USD", "USD", { pegCurrency: "USD" }, 10),
  leaderPreset("usd-top25", "USD", "USD", { pegCurrency: "USD" }, 25),
  leaderPreset("usd-top50", "USD", "USD", { pegCurrency: "USD" }, 50),
  leaderPreset("non-usd-top10", "Non-USD", "non-USD", { excludePegCurrency: "USD" }, 10),
  leaderPreset("non-usd-top25", "Non-USD", "non-USD", { excludePegCurrency: "USD" }, 25),
  leaderPreset("non-usd-top50", "Non-USD", "non-USD", { excludePegCurrency: "USD" }, 50),
  leaderPreset("eur-top10", "EUR", "euro", { pegCurrency: "EUR" }, 10),
  leaderPreset("gold-top5", "Gold", "gold-backed", { pegCurrency: "GOLD" }, 5),
  {
    id: "mcap-ge-1b",
    label: "Over $1B",
    description: "Tracked stablecoins at or above $1B market cap",
    category: "market-cap",
    kind: "market-cap",
    minMarketCapUsd: 1_000_000_000,
  },
  {
    id: "mcap-ge-100m",
    label: "Over $100M",
    description: "Tracked stablecoins at or above $100M market cap",
    category: "market-cap",
    kind: "market-cap",
    minMarketCapUsd: 100_000_000,
  },
] as const satisfies readonly (TelegramPresetDefinitionShape & { id: string })[]);

export type TelegramPresetId = (typeof TELEGRAM_PRESET_DEFINITIONS)[number]["id"];

export type TelegramPresetDefinition = TelegramPresetDefinitionShape & {
  id: TelegramPresetId;
};

export const TELEGRAM_PRESET_IDS = TELEGRAM_PRESET_DEFINITIONS.map(
  ({ id }) => id,
) as readonly TelegramPresetId[];

export const TELEGRAM_PRESET_DEFINITION_BY_ID: ReadonlyMap<TelegramPresetId, TelegramPresetDefinition> = new Map(
  TELEGRAM_PRESET_DEFINITIONS.map((definition) => [definition.id, definition] as const),
);

export const TELEGRAM_PRESET_LABEL_BY_ID: ReadonlyMap<TelegramPresetId, string> = new Map(
  TELEGRAM_PRESET_DEFINITIONS.map((definition) => [definition.id, definition.label] as const),
);
