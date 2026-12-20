#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { collectChangedFiles } from "../lib/changed-files.mts";
import { assertCliUsage, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const domains = {
  "Safety Score": /^(?:shared\/(?:lib|data)|worker\/src\/lib)\/safety-score-v(?:9|10)\//,
  supply: /^(?:shared\/lib\/supply\.ts$|worker\/src\/cron\/sync-stablecoins\/)/,
  "D1 migrations": /^worker\/migrations\//,
  methodology: /^(?:shared\/lib\/classification|src\/lib\/methodology-content)\.ts$/,
  "CI policy": /^(?:scripts\/ci\/|eslint\.config\.mjs$)/,
};

function family(model: unknown) {
  if (typeof model !== "string") return;
  switch (model.trim().toLowerCase()) {
    case "astra": case "openai": case "codex": return "openai";
    case "opus": case "claude": case "anthropic": return "anthropic";
    case "neon": case "gemini": case "google": return "google";
  }
}

interface ReviewOptions {
  body?: string;
  author?: string;
  reviews?: unknown;
  enforce?: boolean;
}

export function reviewVerdict(files: readonly string[], { body = "", author, reviews, enforce }: ReviewOptions) {
  const risks = Object.entries(domains).filter(([, pattern]) => files.some((file) => pattern.test(file))).map(([name]) => name);
  const markers = body.split(/\r?\n/).filter((line) => /^\s*Cross-Model-Review\s*:/i.test(line));
  const records: unknown[] = markers.map((line) => {
    const match = /^\s*Cross-Model-Review:\s*(\w+)\s*\(author:\s*(\w+)\)\s*$/i.exec(line);
    return match && { reviewerModel: match[1], authorModel: match[2] };
  });
  if (reviews !== undefined) records.push(...(Array.isArray(reviews) ? reviews : [reviews]));
  let writer = family(author);
  const reviewers = new Set<string>();
  const verdict = (status: "failed" | "advisory" | "verified" | "not-required", reason: string) =>
    ({ status, reason, risks, author: writer, reviewers: [...reviewers] });
  if (author !== undefined && !writer) return verdict("failed", "Unknown author model family.");
  if (!records.length) {
    if (!risks.length) return verdict("not-required", "No high-risk files changed.");
    return verdict(enforce ? "failed" : "advisory", "Missing Cross-Model-Review: reviewer (author: author).");
  }
  for (const item of records) {
    if (!item || typeof item !== "object" || !("reviewerModel" in item)) return verdict("failed", "Invalid review metadata.");
    const reviewer = family(item.reviewerModel);
    const candidate = "authorModel" in item ? family(item.authorModel) : writer;
    if (!candidate || !reviewer || (writer && candidate !== writer)) return verdict("failed", "Unknown or conflicting model families.");
    writer = candidate;
    reviewers.add(reviewer);
    if (reviewer === writer) return verdict("failed", "Reviewer and author belong to the same family.");
    if (("approved" in item && item.approved !== true) ||
        ("verdict" in item && (typeof item.verdict !== "string" || !/^(?:approved?|pass)$/i.test(item.verdict)))) {
      return verdict("failed", "Review did not approve.");
    }
  }
  return verdict("verified", "Distinct model families recorded.");
}

const usage = `Usage: cross-model-review-gate [--base ref] [--head ref] [--pr-body text|file]
  [--reviews-json file] [--author-model family] [--enforce] [--json]
PR line: Cross-Model-Review: opus (author: astra)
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
