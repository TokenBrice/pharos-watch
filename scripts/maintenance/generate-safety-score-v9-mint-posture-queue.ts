import { resolveV9PublicWitnessTexts, type V9PublicWitnessTextTable } from "@shared/types/safety-score-v9-public-witness-texts";
import { findV9NativeMintComponent } from "@shared/lib/safety-score-v9/control-component-keys";
import { z } from "zod";
import { SafetyScoreV9CurrentResponseSchema } from "@shared/types/safety-score-v9-publication-response";
import { ReportCardsV9CurrentResponseSchema } from "@shared/types/report-cards-v9-current";
import { readFileSync } from "node:fs";
import {
  buildV9CuratedMintPostureQueue,
  type V9CuratedMintPostureInput,
  type V9CuratedMintPostureQueue,
} from "@shared/lib/safety-score-v9/mint-posture-annotation";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import type { V9RatingStatus } from "@shared/types/safety-score-v9-causes";
import {
  assertCliUsage,
  parseStrictCliArgs,
  requireCliString,
  runDirectCli,
  writeCliHelpIfRequested,
  writeJsonOutput,
} from "../lib/cli-args.mjs";

const USAGE = `Usage: npx tsx scripts/maintenance/generate-safety-score-v9-mint-posture-queue.ts [options]

Reports every tracked asset whose curated \`mintAuthority.authorityPosture\`
annotation disagrees with the mint posture V9 derives and publishes. Safety 9.1
demoted the curated field to a validated annotation: it never scores, so a
disagreement is curation work rather than a score effect.

Technical pipeline-gap cards are reported separately in \`pipelineGapCards\`,
never \`nrCards\`. Other cards without a published mint breakdown cannot
disagree with a derived posture that does not exist.

Options:
  --replay <path>    V9 replay artifact or publication payload with cards (required)
  --output <path>    Strict curated-mint-posture queue JSON (required)
  --require-clear    Require valid rated coverage, then fail if disagreements remain
  -h, --help         Show this help`;

export interface V9MintPostureQueueIo {
  readJson(path: string): unknown;
  writeText(path: string, contents: string): void;
  stdout: { write(text: string): unknown };
}

const DEFAULT_IO: V9MintPostureQueueIo = {
  readJson: (path) => JSON.parse(readFileSync(path, "utf8")) as unknown,
  writeText: writeJsonOutput,
  stdout: process.stdout,
};

interface PublishedCard extends V9PublicWitnessTextTable {
  id?: unknown;
  ratingStatus?: V9RatingStatus;
  breakdowns?: { control?: { components?: { key?: string; kind: string; posture?: unknown }[] } | null } | null;
}

const publication = z.union([SafetyScoreV9CurrentResponseSchema, ReportCardsV9CurrentResponseSchema]);
const queueInput = z.union([
  publication,
  z.object({ data: publication }).strict().transform(({ data }) => data),
  z.object({
    kind: z.literal("safety-score-v9-candidate-replay"),
    schemaVersion: z.literal(1),
    lifecycle: z.literal("active"),
    pipeline: z.object({ candidate: SafetyScoreV9CurrentResponseSchema }),
  }).transform(({ pipeline }) => pipeline.candidate),
]);

function readRequiredCoverage(artifact: unknown): PublishedCard[] {
  const result = queueInput.safeParse(artifact);
  assertCliUsage(result.success, "--require-clear requires a valid V9 publication or candidate replay with complete, unique cards");
  const { cards } = result.data;
  assertCliUsage(cards.every(({ id }) => id.trim() === id), "--require-clear requires canonical card IDs");
  assertCliUsage(cards.some((card) => card.ratingStatus === "rated"), "--require-clear requires non-empty rated coverage");
  return cards;
}

/** Cards live under the replay pipeline or directly on a publication payload. */
export function readV9PublishedCards(artifact: unknown): PublishedCard[] {
  const roots = [
    (artifact as { pipeline?: { candidate?: { cards?: unknown } } })?.pipeline?.candidate?.cards,
    (artifact as { cards?: unknown })?.cards,
    (artifact as { data?: { cards?: unknown } })?.data?.cards,
  ];
  const cards = roots.find((value): value is PublishedCard[] => Array.isArray(value));
  assertCliUsage(cards !== undefined, "--replay does not contain a published card array");
  return cards;
}

export function buildV9MintPostureQueueFromCards(cards: readonly PublishedCard[]): V9CuratedMintPostureQueue {
  const inputs: V9CuratedMintPostureInput[] = [];
  for (const card of cards) {
    const assetId = typeof card.id === "string" ? card.id : null;
    if (assetId === null) continue;
    const mint = findV9NativeMintComponent(resolveV9PublicWitnessTexts(card).breakdowns?.control?.components);
    inputs.push({
      assetId,
      ratingStatus: card.ratingStatus,
      curatedPosture: TRACKED_META_BY_ID.get(assetId)?.mintAuthority?.authorityPosture,
      derivedPosture: typeof mint?.posture === "string" ? mint.posture : null,
      publishesBreakdowns: card.breakdowns != null,
    });
  }
  return buildV9CuratedMintPostureQueue(inputs);
}

export function runV9MintPostureQueueCli(
  argv: readonly string[],
  io: V9MintPostureQueueIo = DEFAULT_IO,
): V9CuratedMintPostureQueue | null {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      replay: { type: "string" },
      output: { type: "string" },
      "require-clear": { type: "boolean" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE, io.stdout)) return null;
  const replayPath = requireCliString(values.replay, "--replay");
  const outputPath = requireCliString(values.output, "--output");

  const artifact = io.readJson(replayPath);
  const cards = values["require-clear"] === true ? readRequiredCoverage(artifact) : readV9PublishedCards(artifact);
  const queue = buildV9MintPostureQueueFromCards(cards);
  io.writeText(outputPath, `${JSON.stringify(queue, null, 2)}\n`);
  io.stdout.write(
    `Curated mint-posture queue: ${queue.entries.length} disagreement(s) across ${queue.reviewedAssetCount} asset(s); ` +
      `${queue.nrCards.length} NR card(s), ${queue.pipelineGapCards.length} pipeline-gap card(s) excluded.\n`,
  );
  if (values["require-clear"] === true && queue.entries.length > 0) {
    throw new Error(`${queue.entries.length} curated mint-posture disagreement(s) remain`);
  }
  return queue;
}

runDirectCli(import.meta.url, () => runV9MintPostureQueueCli(process.argv.slice(2)), {
  label: "safety-score-v9:mint-posture-queue",
  usage: USAGE,
});
