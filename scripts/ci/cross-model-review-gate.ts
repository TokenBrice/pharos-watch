#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { collectChangedFiles } from "../lib/changed-files.mts";
import { assertCliUsage, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const domains = {
  "Safety Score": /^(?:shared\/(?:lib|data)|worker\/src\/lib)\/safety-score-v(?:9|10)(?:\/|-[^/]+\.ts$)/,
  supply: /^(?:shared\/lib\/supply\.ts$|worker\/src\/cron\/sync-stablecoins\/)/,
  "D1 migrations": /^worker\/migrations\//,
  methodology: /^(?:shared\/lib\/(?:classification(?:\.ts$|\/)|methodology-versions\/)|src\/lib\/methodology-content\.ts$)/,
  "CI policy": /^(?:\.github\/(?:workflows|actions)\/|scripts\/(?:ci|lib\/eslint-rules)\/|eslint(?:\.typed)?\.config\.mjs$|\.ci\/static-guard-baselines\.json$)/,
};

/** Written by .github/workflows/shock-coverage-refresh.yml, which byte-replays them before it opens the PR. */
const shockRefreshBranch = "automated/shock-coverage-refresh";
const shockRefreshOutput = /^shared\/data\/safety-score-v9\/(?:evaluation-build-manifest-v1\.ts|shock-coverage-(?:measurements-v1|replay-attestations-v1|runtime\.generated)\.json|mechanism-measurements\/[^/]+\/[^/]+-shock-coverage\.summary\.json)$/;

function family(model: unknown) {
  if (typeof model !== "string") return;
  const [id] = model.trim().toLowerCase().split(/[-\s/]/);
  if (["gpt", "astra", "sol", "terra", "luna", "openai", "codex"].includes(id)) return "openai";
  if (["claude", "opus", "sonnet", "haiku", "fable", "mythos", "anthropic"].includes(id)) return "anthropic";
  if (["gemini", "neon", "carbon", "helium", "google"].includes(id)) return "google";
  if (id === "glm" || id === "zhipu") return "zhipu";
  if (id === "grok" || id === "xai") return "xai";
  if (id === "deepseek") return "deepseek";
}

interface ReviewOptions {
  body?: string;
  author?: string;
  reviews?: unknown;
  enforce?: boolean;
  headBranch?: string;
  /** `owner/name` of the head and base repositories; they differ on a fork. */
  headRepo?: string;
  repo?: string;
}

export function reviewVerdict(files: readonly string[], { body = "", author, reviews, enforce, headBranch, headRepo, repo }: ReviewOptions) {
  const risks = Object.entries(domains).filter(([, pattern]) => files.some((file) => pattern.test(file))).map(([name]) => name);
  const marker = /^Cross[- ]Model[- ]Review\s*:\s*/i;
  const records: unknown[] = body.split(/\r?\n/).map((line) => line.trim().replace(/^[-*]\s+/, "")).filter((line) => marker.test(line)).map((line) => {
    const match = /^([\w./-]+)\s*\(\s*author\s*:\s*([\w./-]+)\s*\)\s*(?:->|→|—)\s*(\w+)$/i.exec(line.replace(marker, ""));
    return match && { reviewerModel: match[1], authorModel: match[2], verdict: match[3] };
  });
  if (reviews !== undefined) records.push(...(Array.isArray(reviews) ? reviews : [reviews]));
  let writer = family(author);
  const reviewers = new Set<string>();
  const verdict = (status: "failed" | "advisory" | "verified" | "not-required", reason: string) =>
    ({ status, reason, risks, author: writer, reviewers: [...reviewers] });
  const invalid = (reason: string) => verdict(enforce ? "failed" : "advisory", reason);
  if (author !== undefined && !writer) return invalid("Unknown author model family.");
  if (!records.length) {
    if (!risks.length) return verdict("not-required", "No high-risk files changed.");
    if (headBranch === shockRefreshBranch && headRepo && headRepo === repo && files.every((file) => shockRefreshOutput.test(file))) {
      return verdict("not-required", "Automated shock-coverage refresh with generated outputs only.");
    }
    return invalid("Missing Cross-Model-Review: reviewer (author: author) -> APPROVE");
  }
  for (const item of records) {
    if (!item || typeof item !== "object" || !("reviewerModel" in item)) return invalid("Invalid review metadata.");
    const reviewer = family(item.reviewerModel);
    const candidate = "authorModel" in item ? family(item.authorModel) : writer;
    if (!candidate || !reviewer || (writer && candidate !== writer)) return invalid("Unknown or conflicting model families.");
    writer = candidate;
    reviewers.add(reviewer);
    if (reviewer === writer) return invalid("Reviewer and author belong to the same family.");
    if (("approved" in item && item.approved !== true) ||
        !("verdict" in item) || typeof item.verdict !== "string" || !/^(?:approved?|pass|approve_with_fixes)$/i.test(item.verdict)) {
      return invalid("Review did not approve.");
    }
  }
  return verdict("verified", "Distinct model families recorded.");
}

const usage = `Usage: cross-model-review-gate [--base ref] [--head ref] [--pr-body text|file]
  [--reviews-json file] [--author-model family] [--enforce] [--json]
PR line: Cross-Model-Review: opus (author: astra) -> APPROVE
JSON: [{"reviewerModel":"opus","authorModel":"astra","verdict":"approved"}]`;

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: {
    base: { type: "string" }, head: { type: "string" }, "pr-body": { type: "string" },
    "reviews-json": { type: "string" }, "author-model": { type: "string" },
    enforce: { type: "boolean" }, json: { type: "boolean" },
  } });
  if (writeCliHelpIfRequested(values, usage)) return;
  const base = String(values.base ?? process.env.PR_BASE_SHA ?? "origin/main");
  const head = String(values.head ?? process.env.PR_HEAD_SHA ?? "HEAD");
  assertCliUsage(!base.startsWith("-") && !head.startsWith("-"), "Invalid ref");
  const input = String(values["pr-body"] ?? "");
  const result = reviewVerdict(collectChangedFiles({ base, head }), {
    body: existsSync(input) ? readFileSync(input, "utf8") : input,
    reviews: values["reviews-json"] ? JSON.parse(readFileSync(String(values["reviews-json"]), "utf8")) : undefined,
    author: typeof values["author-model"] === "string" ? values["author-model"] : undefined,
    enforce: values.enforce === true || process.env.CROSS_MODEL_REVIEW_ENFORCE === "true",
    headBranch: process.env.PR_HEAD_REF, headRepo: process.env.PR_HEAD_REPO, repo: process.env.GITHUB_REPOSITORY,
  });
  const summary = [
    `### Cross-model review — ${result.status}`, result.reason,
    `Domains: ${result.risks.join(", ") || "none"}`,
    `Author: ${result.author ?? "unknown"} · Reviewers: ${result.reviewers.join(", ") || "none"}`,
  ].join("\n\n");
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n\n");
  console.log(values.json ? JSON.stringify(result) : summary);
  if (result.status === "failed") process.exitCode = 1;
});
