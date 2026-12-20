import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  FailureScenarioSchema,
  FailureScenariosByIdSchema,
  computeFailureScenarioContentHash,
} from "@shared/lib/failure-scenarios";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import type { FailureScenario } from "@shared/types/failure-scenarios";
import { OwnerRulingIdSchema, OwnerRulingsRegistrySchema } from "@shared/types/owner-rulings";
import {
  assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli, writeCliHelpIfRequested,
} from "../lib/cli-args.mjs";

const SCENARIO_PATH = "data/failure-scenarios.json";
const OWNER_RULINGS_PATH = "shared/data/owner-rulings.json";
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const USAGE = `Usage:
  npm run scenarios:approve -- --render-brief --coin <id> [--json]
  npm run scenarios:approve -- --record-approval --coin <id> --approved-by <ref> --content-sha256 <sha256> [--json]
  npm run scenarios:approve -- <coinId> --reviewer <name> [--yes]

--render-brief prints a read-only, plain-English approval card: the coin, the
  failure premise, which primary sources and path facts changed since the last
  approved version, the recommended decision and the exact contentSha256.
--record-approval records an approval the maintainer gave for exactly that
  contentSha256. A fingerprint that does not match the current content is
  refused (exit 1) and nothing is written. --approved-by names the maintainer,
  or an owner ruling id (DEC-YYYYMMDD-N) from ${OWNER_RULINGS_PATH} whose
  decision says "Approve <coinId> content <sha256>." Never originate or infer an approval.
<coinId> --reviewer is the interactive maintainer prompt (requires a TTY;
  --yes skips only the confirmation).
Exit 0: brief printed or approval recorded; 1: refused or runtime error; 2: usage error.`;

type ScenarioDiffKind = "added" | "removed" | "changed";
export interface ScenarioDiffEntry { kind: ScenarioDiffKind; key: string; label: string; fields: string[] }
export interface ScenarioBaseline { scenario: FailureScenario; commit: string; reviewedBy: string; reviewedAt: string }
export interface ScenarioBrief {
  coinId: string;
  title: string;
  reviewState: "draft" | "approved-current" | "approved-edited";
  approval: { reviewedBy: string; reviewedAt: string } | null;
  premise: string;
  thesis: string;
  sources: { id: string; label: string; url: string; observedAt: string | null }[];
  contentSha256: string;
  baseline: { commit: string; reviewedBy: string; reviewedAt: string; contentSha256: string } | { unavailableReason: string };
  changes: {
    framing: string[];
    sources: ScenarioDiffEntry[];
    stages: ScenarioDiffEntry[];
    falsifiers: ScenarioDiffEntry[];
    keyFigures: ScenarioDiffEntry[];
    defenders: ScenarioDiffEntry[];
    exposure: ScenarioDiffEntry[];
    evidencePin: string[];
  } | null;
  conditions: {
    invalidates: Record<"not-met" | "unverified" | "met", number>;
    repin: Record<"not-met" | "unverified" | "met", number>;
    met: string[];
    unverified: string[];
  };
  recommendation: { decision: "do-not-approve" | "no-action" | "approve-if-confirmed"; reason: string };
}

function keyedDiff<T>(before: readonly T[], after: readonly T[], key: (entry: T) => string, label: (entry: T) => string): ScenarioDiffEntry[] {
  const previous = new Map(before.map((entry) => [key(entry), entry]));
  const current = new Map(after.map((entry) => [key(entry), entry]));
  const diff: ScenarioDiffEntry[] = [];
  for (const [id, entry] of current) {
    const old = previous.get(id);
    if (!old) {
      diff.push({ kind: "added", key: id, label: label(entry), fields: [] });
      continue;
    }
    const fields = [...new Set([...Object.keys(old as object), ...Object.keys(entry as object)])]
      .filter((field) => stableJsonStringifyV1((old as Record<string, unknown>)[field]) !== stableJsonStringifyV1((entry as Record<string, unknown>)[field]))
      .sort();
    if (fields.length) diff.push({ kind: "changed", key: id, label: label(entry), fields });
  }
  for (const [id, entry] of previous) {
    if (!current.has(id)) diff.push({ kind: "removed", key: id, label: label(entry), fields: [] });
  }
  return diff;
}

function allStages(scenario: FailureScenario) {
  return [...scenario.stages, ...(scenario.branchPoint?.branches.flatMap((branch) => branch.stages) ?? [])];
}

/** Title, thesis, premise, window and route framing; stages are compared separately. */
function framing(scenario: FailureScenario): Record<string, unknown> {
  const branchPoint = scenario.branchPoint && {
    ...scenario.branchPoint,
    branches: scenario.branchPoint.branches.map(({ stages: _stages, ...branch }) => branch),
  };
  return { title: scenario.title, thesis: scenario.thesis, premise: scenario.premise, window: scenario.window, branchPoint };
}

/** Pure: domain-level brief of `scenario` against its last approved version, if known. */
export function buildScenarioBrief(
  scenario: FailureScenario,
  baseline: ScenarioBaseline | { unavailableReason: string },
): ScenarioBrief {
  const contentSha256 = computeFailureScenarioContentHash(scenario);
  const review = scenario.review;
  const reviewState = review.status !== "approved" ? "draft"
    : review.contentSha256 === contentSha256 ? "approved-current" : "approved-edited";
  const conditions: ScenarioBrief["conditions"] = {
    invalidates: { "not-met": 0, unverified: 0, met: 0 },
    repin: { "not-met": 0, unverified: 0, met: 0 },
    met: [],
    unverified: [],
  };
  for (const falsifier of scenario.falsifiers) {
    conditions[falsifier.effect === "re-pin" ? "repin" : "invalidates"][falsifier.status]++;
    if (falsifier.status === "met") conditions.met.push(`${falsifier.id}: ${falsifier.condition}`);
    if (falsifier.status === "unverified") conditions.unverified.push(`${falsifier.id}: ${falsifier.condition}`);
  }
  const previous = "scenario" in baseline ? baseline.scenario : null;
  const changes: ScenarioBrief["changes"] = previous ? {
    framing: Object.keys(framing(scenario))
      .filter((field) => stableJsonStringifyV1(framing(previous)[field]) !== stableJsonStringifyV1(framing(scenario)[field])),
    sources: keyedDiff(previous.sources, scenario.sources, (source) => source.id, (source) => source.label),
    stages: keyedDiff(allStages(previous), allStages(scenario), (stage) => stage.id, (stage) => stage.title),
    falsifiers: keyedDiff(previous.falsifiers, scenario.falsifiers, (falsifier) => falsifier.id, (falsifier) => falsifier.condition),
    keyFigures: keyedDiff(previous.keyFigures, scenario.keyFigures, (figure) => figure.label, (figure) => figure.label),
    defenders: keyedDiff(previous.defenders, scenario.defenders, (defender) => defender.name, (defender) => defender.name),
    exposure: keyedDiff(previous.exposure, scenario.exposure, (entry) => entry.label, (entry) => entry.label),
    evidencePin: (["chainId", "block", "observedAt"] as const)
      .filter((field) => previous.evidencePin[field] !== scenario.evidencePin[field]),
  } : null;
  if (previous && changes) {
    const paths = (record: FailureScenario) => new Map([
      { id: null, stages: record.stages }, ...(record.branchPoint?.branches ?? []),
    ].map(({ id, stages }) => [id, stages.map((stage) => stage.id).join(" → ")]));
    const before = paths(previous), after = paths(scenario);
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      if (before.get(id) !== after.get(id)) {
        changes.framing.push(`stage order (${id ?? "main path"}): ${before.get(id) ?? "none"} to ${after.get(id) ?? "none"}`);
      }
    }
    if (!Object.values(changes).some((rows) => rows.length) && computeFailureScenarioContentHash(previous) !== contentSha256) {
      const fields = (record: FailureScenario) => Object.entries(record).filter(([key]) => key !== "review");
      const prior = new Map(fields(previous));
      const current = new Map(fields(scenario));
      for (const field of new Set([...prior.keys(), ...current.keys()])) {
        if (stableJsonStringifyV1(prior.get(field)) !== stableJsonStringifyV1(current.get(field))) {
          changes.framing.push(`${field} structure or ordering`);
        }
      }
    }
  }
  let recommendation: ScenarioBrief["recommendation"];
  if (conditions.met.length) {
    recommendation = { decision: "do-not-approve", reason: "A recorded condition is met, so the scenario cannot publish. Withdraw it, or revise and verify it before asking again." };
  } else if (reviewState === "approved-current") {
    recommendation = { decision: "no-action", reason: "This exact content is already approved and publishing." };
  } else {
    recommendation = {
      decision: "approve-if-confirmed",
      reason: `Approve only if the premise and ${previous ? "the changes listed above" : "the primary sources listed above"} match your reading of the cited sources; otherwise ask for a revision.${conditions.unverified.length ? ` ${conditions.unverified.length} condition(s) remain unverified and will be shown to readers as evidence gaps.` : ""}`,
    };
  }
  return {
    coinId: scenario.coinId,
    title: scenario.title,
    reviewState,
    approval: review.status === "approved" ? { reviewedBy: review.reviewedBy, reviewedAt: review.reviewedAt } : null,
    premise: scenario.premise,
    thesis: scenario.thesis,
    sources: scenario.sources.map(({ id, label, url, observedAt }) => ({ id, label, url, observedAt: observedAt ?? null })),
    contentSha256,
    baseline: "scenario" in baseline
      ? { commit: baseline.commit, reviewedBy: baseline.reviewedBy, reviewedAt: baseline.reviewedAt, contentSha256: computeFailureScenarioContentHash(baseline.scenario) }
      : baseline,
    changes,
    conditions,
    recommendation,
  };
}

const FIELD_NAMES: Record<string, string> = {
  url: "link", label: "name", observedAt: "observation date", block: "block", condition: "wording", status: "status",
  effect: "effect", sourceIds: "cited sources", evidence: "evidence strength", value: "value", verdict: "verdict",
  why: "explanation", detail: "detail", action: "action", actor: "actor", explanation: "explanation", title: "title",
  checkedAtBlock: "checked block", targets: "contracts", elapsed: "time needed", cost: "cost", missingDefense: "missing defence",
};

function describeDiff(entries: readonly ScenarioDiffEntry[]): string[] {
  return entries.map(({ kind, key, label, fields }) => {
    const detail = kind === "changed" ? ` (${fields.map((field) => FIELD_NAMES[field] ?? field).join(", ")})` : "";
    return `  • ${kind}: ${label === key ? key : `${label} [${key}]`}${detail}`;
  });
}

/** Plain-English card for a non-developer maintainer. */
export function renderScenarioBrief(brief: ScenarioBrief): string {
  const state = brief.reviewState === "draft" ? "Draft, not published"
    : brief.reviewState === "approved-current" ? `Approved by ${brief.approval!.reviewedBy} on ${brief.approval!.reviewedAt.slice(0, 10)}; content unchanged since then`
      : `Approved by ${brief.approval!.reviewedBy} on ${brief.approval!.reviewedAt.slice(0, 10)}, but the content has been edited since, so it is withheld from the site until re-approved`;
  const lines = [
    `Failure scenario approval brief: ${brief.coinId}`,
    `Scenario: ${brief.title}`,
    `Status: ${state}`,
    "",
    "What the scenario claims",
    `  Premise: ${brief.premise}`,
    `  Thesis: ${brief.thesis}`,
    "",
  ];
  if ("unavailableReason" in brief.baseline || !brief.changes) {
    lines.push(
      `What changed: no earlier approved version is available (${"unavailableReason" in brief.baseline ? brief.baseline.unavailableReason : "unknown"}). Review the whole scenario.`,
      `  Primary sources to check (${brief.sources.length}):`,
      ...brief.sources.map((source) => `    • ${source.label}${source.observedAt ? `, observed ${source.observedAt.slice(0, 10)}` : ""}: ${source.url}`),
    );
  } else {
    const { changes } = brief;
    lines.push(`What changed since the version ${brief.baseline.reviewedBy} approved on ${brief.baseline.reviewedAt.slice(0, 10)} (commit ${brief.baseline.commit.slice(0, 9)})`);
    const sections: [string, string[]][] = [
      ["Framing (title, thesis, premise, window, alternative routes)", changes.framing.map((field) => `  • changed: ${field}`)],
      ["Primary sources", describeDiff(changes.sources)],
      ["Failure path steps", describeDiff(changes.stages)],
      ["Conditions that would break or outdate the path", describeDiff(changes.falsifiers)],
      ["Key figures", describeDiff(changes.keyFigures)],
      ["Who could stop it", describeDiff(changes.defenders)],
      ["Exposure", describeDiff(changes.exposure)],
      ["Evidence pin (chain, block, date)", changes.evidencePin.map((field) => `  • changed: ${FIELD_NAMES[field] ?? field}`)],
    ];
    const changed = sections.filter(([, rows]) => rows.length);
    if (!changed.length) lines.push("  Nothing in the scenario content changed.");
    for (const [title, rows] of changed) lines.push(`  ${title}:`, ...rows.map((row) => `  ${row}`));
  }
  const { invalidates, repin } = brief.conditions;
  lines.push(
    "",
    "Conditions on record",
    `  Path-breaking: ${invalidates["not-met"]} not met, ${invalidates.unverified} unverified, ${invalidates.met} met`,
    `  Re-pin triggers: ${repin["not-met"]} not met, ${repin.unverified} unverified, ${repin.met} met`,
    ...brief.conditions.met.map((condition) => `  MET: ${condition}`),
    ...brief.conditions.unverified.map((condition) => `  Unverified: ${condition}`),
    "",
    `Recommended decision: ${brief.recommendation.decision === "do-not-approve" ? "do not approve" : brief.recommendation.decision === "no-action" ? "no action needed" : "approve if confirmed"}`,
    `  ${brief.recommendation.reason}`,
    "",
    `Content fingerprint (contentSha256): ${brief.contentSha256}`,
  );
  if (brief.recommendation.decision === "approve-if-confirmed") {
    lines.push(
      "An approval binds only this fingerprint; any later edit needs a new brief. To record it:",
      `  npm run scenarios:approve -- --record-approval --coin ${brief.coinId} --approved-by "<maintainer or DEC id>" --content-sha256 ${brief.contentSha256}`,
    );
  }
  return lines.join("\n");
}

/** Most recent committed version of the record carrying a valid approval (optionally a specific approved hash). */
export function findApprovedBaseline(
  coinId: string,
  targetHash: string | undefined,
  readRevision: (commit: string) => string,
  commits: readonly string[],
): ScenarioBaseline | { unavailableReason: string } {
  for (const commit of commits) {
    let record: FailureScenario | undefined;
    try {
      // Per record: an older file may fail today's schema for an unrelated coin.
      const raw = (JSON.parse(readRevision(commit)) as Record<string, unknown>)[coinId];
      const parsed = FailureScenarioSchema.safeParse(raw);
      record = parsed.success && parsed.data.coinId === coinId ? parsed.data : undefined;
    } catch {
      continue;
    }
    if (record?.review.status !== "approved") continue;
    const hash = computeFailureScenarioContentHash(record);
    if (hash !== record.review.contentSha256 || (targetHash !== undefined && hash !== targetHash)) continue;
    return { scenario: record, commit, reviewedBy: record.review.reviewedBy, reviewedAt: record.review.reviewedAt };
  }
  return { unavailableReason: targetHash === undefined ? "this scenario has never been approved in the recorded history" : "the approved version is not in the recorded history" };
}

function gitBaseline(scenario: FailureScenario): ScenarioBaseline | { unavailableReason: string } {
  const targetHash = scenario.review.status === "approved" ? scenario.review.contentSha256 : undefined;
  let commits: string[];
  try {
    commits = execFileSync("git", ["log", "--format=%H", "-n", "500", "--", SCENARIO_PATH], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n").filter(Boolean);
  } catch (error) {
    return { unavailableReason: `git history unreadable: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}` };
  }
  return findApprovedBaseline(scenario.coinId, targetHash, (commit) => execFileSync("git", ["show", `${commit}:${SCENARIO_PATH}`], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024,
  }), commits);
}

/** A DEC reference must name a recorded owner ruling that quotes the exact fingerprint. */
export function assertApprovalReference(approvedBy: string, coinId: string, contentSha256: string, rulingsJson: string | null): void {
  if (!/^DEC-/u.test(approvedBy)) return;
  assertCliUsage(OwnerRulingIdSchema.safeParse(approvedBy).success, `--approved-by ${approvedBy} is not a DEC-YYYYMMDD-N ruling id`);
  if (rulingsJson === null) throw new Error(`Owner ruling ${approvedBy} cannot be checked: ${OWNER_RULINGS_PATH} is missing`);
  const ruling = OwnerRulingsRegistrySchema.parse(JSON.parse(rulingsJson)).rulings.find((entry) => entry.id === approvedBy);
  if (!ruling) throw new Error(`Owner ruling ${approvedBy} is not recorded in ${OWNER_RULINGS_PATH}`);
  if (!ruling.decision.includes(contentSha256)) {
    throw new Error(`Owner ruling ${approvedBy} does not quote contentSha256 ${contentSha256}; refusing to record approval`);
  }
  // Require the entire disposition to be affirmative. A quoted approval in a
  // rejection or a subsequent hold must never count as an approval.
  const [action, subject, ...content] = ruling.decision.replace(/\.$/u, "").split(/[\s:=]+/u);
  const fingerprint = content.pop();
  if (!/^approved?$/iu.test(action) || subject !== coinId || fingerprint !== contentSha256 ||
      (content.length && !/^content(?:Sha256)?$/iu.test(content.join(" ")))) {
    throw new Error(`Owner ruling ${approvedBy} must explicitly approve ${coinId} content ${contentSha256}`);
  }
}

/** Verify the fingerprint against current content and return the updated file text, or throw. */
export function recordScenarioApproval(
  source: string,
  options: { coinId: string; approvedBy: string; contentSha256: string; now: Date },
): { next: string; scenario: FailureScenario } {
  const all = FailureScenariosByIdSchema.parse(JSON.parse(source));
  assertCliUsage(Object.hasOwn(all, options.coinId), `No scenario for ${options.coinId}`);
  const scenario = all[options.coinId]!;
  if (scenario.falsifiers.some((falsifier) => falsifier.status === "met")) {
    throw new Error("Cannot approve a scenario with a met falsifier; revise and verify the scenario first");
  }
  const current = computeFailureScenarioContentHash(scenario);
  if (current !== options.contentSha256) {
    throw new Error(`contentSha256 mismatch for ${options.coinId}: approval quotes ${options.contentSha256} but the current content is ${current}. The scenario changed after the brief; render a new brief and obtain a fresh approval. No file changed.`);
  }
  if (options.approvedBy.startsWith("DEC-")) {
    assertApprovalReference(options.approvedBy, options.coinId, current,
      existsSync(OWNER_RULINGS_PATH) ? readFileSync(OWNER_RULINGS_PATH, "utf8") : null);
  }
  scenario.review = { status: "approved", reviewedBy: options.approvedBy, reviewedAt: options.now.toISOString(), contentSha256: current };
  return { next: `${JSON.stringify(all, null, 2)}\n`, scenario };
}

async function interactiveApproval(coinId: string, reviewer: string, yes: boolean): Promise<void> {
  const path = resolve(SCENARIO_PATH);
  const original = readFileSync(path, "utf8");
  const all = FailureScenariosByIdSchema.parse(JSON.parse(original));
  assertCliUsage(Object.hasOwn(all, coinId), `No scenario for ${coinId}`);
  const scenario = all[coinId]!;
  if (scenario.falsifiers.some((falsifier) => falsifier.status === "met")) {
    throw new Error("Cannot approve a scenario with a met falsifier; revise and verify the scenario first");
  }
  const { review: _review, ...content } = scenario;
  const contentSha256 = computeFailureScenarioContentHash(scenario);
  console.log(`Scenario: ${coinId}\nReviewer: ${reviewer}\nCanonical content (review excluded):`);
  console.log(stableJsonStringifyV1(content));
  console.log(`SHA-256: ${contentSha256}`);
  if (!yes) {
    assertCliUsage(process.stdin.isTTY === true && process.stdout.isTTY === true,
      `Interactive confirmation requires a TTY. Without one, run --render-brief --coin ${coinId}, then --record-approval with the printed contentSha256`);
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    let answer: string;
    try {
      answer = await prompt.question(`Type "approve ${coinId}" to approve this exact content: `);
    } finally {
      prompt.close();
    }
    if (answer !== `approve ${coinId}`) throw new Error("Approval cancelled; no file changed");
  }
  if (readFileSync(path, "utf8") !== original) {
    throw new Error("Scenario file changed during confirmation; review the new content and run approval again");
  }
  const { next, scenario: approved } = recordScenarioApproval(original, { coinId, approvedBy: reviewer, contentSha256, now: new Date() });
  writeFileSync(path, next);
  console.log(`Approved ${coinId}; reviewed at ${approved.review.status === "approved" ? approved.review.reviewedAt : ""}.`);
}

runDirectCli(import.meta.url, async () => {
  const { values, positionals } = parseStrictCliArgs(process.argv.slice(2), {
    allowPositionals: true,
    conflicts: [["render-brief", "record-approval"], ["render-brief", "reviewer"], ["record-approval", "reviewer"], ["render-brief", "yes"], ["record-approval", "yes"]],
    options: {
      reviewer: { type: "string" }, yes: { type: "boolean" },
      "render-brief": { type: "boolean" }, "record-approval": { type: "boolean" },
      coin: { type: "string" }, "approved-by": { type: "string" }, "content-sha256": { type: "string" }, json: { type: "boolean" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const mode = values["render-brief"] === true ? "brief" : values["record-approval"] === true ? "record" : "interactive";
  if (mode === "interactive") {
    assertCliUsage(values.coin === undefined && values["approved-by"] === undefined && values["content-sha256"] === undefined && values.json === undefined,
      "--coin, --approved-by, --content-sha256 and --json need --render-brief or --record-approval");
    assertCliUsage(positionals.length === 1, "Exactly one coinId is required");
    const reviewer = requireCliString(values.reviewer, "--reviewer");
    assertCliUsage(reviewer === reviewer.trim(), "Reviewer must not have surrounding whitespace");
    await interactiveApproval(positionals[0]!, reviewer, values.yes === true);
    return;
  }
  assertCliUsage(positionals.length === 0, "Use --coin <id> instead of a positional coinId");
  const coinId = requireCliString(values.coin, "--coin");
  const path = resolve(SCENARIO_PATH);
  const source = readFileSync(path, "utf8");
  if (mode === "brief") {
    assertCliUsage(values["approved-by"] === undefined && values["content-sha256"] === undefined, "--approved-by and --content-sha256 belong to --record-approval");
    const all = FailureScenariosByIdSchema.parse(JSON.parse(source));
    assertCliUsage(Object.hasOwn(all, coinId), `No scenario for ${coinId}`);
    const brief = buildScenarioBrief(all[coinId]!, gitBaseline(all[coinId]!));
    console.log(values.json === true ? JSON.stringify(brief, null, 2) : renderScenarioBrief(brief));
    return;
  }
  const approvedBy = requireCliString(values["approved-by"], "--approved-by");
  assertCliUsage(approvedBy === approvedBy.trim(), "--approved-by must not have surrounding whitespace");
  const contentSha256 = requireCliString(values["content-sha256"], "--content-sha256");
  assertCliUsage(SHA256_PATTERN.test(contentSha256), "--content-sha256 must be 64 lowercase hex characters");
  const { next, scenario } = recordScenarioApproval(source, { coinId, approvedBy, contentSha256, now: new Date() });
  if (readFileSync(path, "utf8") !== source) throw new Error("Scenario file changed while recording; render a new brief and run approval again");
  writeFileSync(path, next);
  const result = { coinId, approvedBy, contentSha256, reviewedAt: scenario.review.status === "approved" ? scenario.review.reviewedAt : null };
  console.log(values.json === true ? JSON.stringify(result, null, 2) : `Approved ${coinId} (${contentSha256}) for ${approvedBy}; reviewed at ${result.reviewedAt}.`);
}, { label: "scenarios:approve", usage: USAGE });
