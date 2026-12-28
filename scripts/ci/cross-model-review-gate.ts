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

function familyToken(id: string) {
  if (["gpt", "astra", "sol", "terra", "luna", "openai", "codex"].includes(id)) return "openai";
  if (["claude", "opus", "sonnet", "haiku", "fable", "mythos", "anthropic"].includes(id)) return "anthropic";
  if (["gemini", "neon", "carbon", "helium", "google"].includes(id)) return "google";
  if (id === "glm" || id === "zhipu") return "zhipu";
  if (id === "grok" || id === "xai") return "xai";
  if (id === "deepseek") return "deepseek";
}

const effort = "(?:low|medium|high|xhigh|max)";
const qualifier = new RegExp(String.raw`^(?:[vr]?\d+(?:\.\d+)*o?|fast|flash|latest|lite|mini|nano|preview|pro|turbo|${effort})$`);

/**
 * Resolves one model, spaced or not ("Claude Opus 5.6"), from a PR line, JSON record or flag. Every component must be a
 * family name, version, release variant or effort, so prose, placeholders and mixed families ("opus/neon") stay unknown.
 */
function family(model: unknown) {
  if (typeof model !== "string") return;
  const [first, ...rest] = model.trim().toLowerCase().split(/\s+|[-/]/);
  const id = familyToken(first);
  return rest.every((part) => qualifier.test(part) || (id && familyToken(part) === id)) ? id : undefined;
}

const names = String.raw`[\w./-]+(?:[ \t]+[\w./-]+)*`;
// Notes after a verdict use a closed vocabulary so a condition or withdrawal can never ride along with an approval.
const note = String.raw`(?:[0-9a-f]{7,40}|(?:0|no) (?:blockers?|majors?|blocking findings)|(?:\d+|no) (?:non-blocking )?minors?)`;
const reviewMarker = /^(?:\*\*)?Cross[- ]Model[- ]Review(?:\*\*)?\s*:(?:\*\*)?\s*/i;
const reviewBody =
  String.raw`^(${names}(?:\s*\+\s*${names})*)\s*\(\s*(?:${effort}\s*,\s*)?author\s*:\s*(${names})\s*\)` +
  String.raw`\s*(?:->|→|—)\s*(\w+?)(?:\s+\(${note}(?:,\s*${note})*\))?`;
const reviewLine = new RegExp(reviewBody + "$", "i");
// Match closing decoration at the boundary. Never join words across embedded markup.
const decoratedReviewLine = new RegExp(reviewBody + String.raw`(?:[^\w<)]|_|<\/[a-z][\w-]*>)*$`, "i");

const approval = /^(?:approved?|pass|approve_with_fixes)$/i;
const markup = String.raw`(?:[^\w<[]|_|<[^>]*>|\[(?:x\])?)*`;
const formattedMarker = new RegExp(String.raw`^(?:${markup}\d+[.)])?${markup}Cross[- ]Model[- ]Review(?:[^\w:<]|_|<[^>]*>)*:${markup}`, "i");

function parseReview(text: string, pattern = reviewLine) {
  const match = pattern.exec(text);
  return match ? match[1].split("+").map((reviewer) =>
    ({ reviewerModel: reviewer, authorModel: match[2], verdict: match[3] })) : [null];
}

/** Approvals need the documented form. Under any other markdown, only a line that is not a clean approval counts. */
function parseReviewLine(line: string) {
  if (reviewMarker.test(line)) return parseReview(line.replace(reviewMarker, ""));
  const prefix = formattedMarker.exec(line);
  if (!prefix) return [];
  const found = parseReview(line.slice(prefix[0].length), decoratedReviewLine);
  return found.every((record) => record && approval.test(record.verdict)) ? [] : found;
}

interface ReviewOptions {
  body?: string;
  author?: string;
  reviews?: unknown;
  enforce?: boolean;
}

export function reviewVerdict(files: readonly string[], { body = "", author, reviews, enforce }: ReviewOptions) {
  const risks = Object.entries(domains).filter(([, pattern]) => files.some((file) => pattern.test(file))).map(([name]) => name);
  const records: unknown[] = body.split(/\r?\n/).map((line) => line.trim().replace(/^[-*]\s+/, "")).flatMap(parseReviewLine);
  if (reviews !== undefined) records.push(...(Array.isArray(reviews) ? reviews : [reviews]));
  let writer = family(author);
  const reviewers = new Set<string>();
  const verdict = (status: "failed" | "advisory" | "verified" | "not-required", reason: string) =>
    ({ status, reason, risks, author: writer, reviewers: [...reviewers] });
  const invalid = (reason: string) => verdict(enforce ? "failed" : "advisory", reason);
  if (author !== undefined && !writer) return invalid("Unknown author model family.");
  if (!records.length) {
    if (!risks.length) return verdict("not-required", "No high-risk files changed.");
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
        !("verdict" in item) || typeof item.verdict !== "string" || !approval.test(item.verdict)) {
      return invalid("Review did not approve.");
    }
  }
  return verdict("verified", "Distinct model families recorded.");
}

const usage = `Usage: cross-model-review-gate [--base ref] [--head ref] [--pr-body text|file]
  [--reviews-json file] [--author-model family] [--enforce] [--json]
PR line: Cross-Model-Review: opus (author: astra) -> APPROVE
  Join reviewers sharing that verdict with " + ".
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
