import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli } from "../lib/cli-args.mjs";
import { renderMarkdownRows } from "../lib/markdown-report";

const issues = z.array(
  z.object({
    number: z.number().int().positive(),
    title: z.string(),
    body: z.string().nullish(),
    labels: z.array(z.union([z.string(), z.object({ name: z.string() }).transform((label) => label.name)])),
    state: z.string().optional(),
    createdAt: z.iso.datetime({ offset: true }).optional(),
  }),
);

export function sweepIssues(input: unknown, today: string, now = Date.parse(today)) {
  assertCliUsage(z.iso.date().safeParse(today).success, "Expected --today YYYY-MM-DD");
  const rows = [];
  for (const { number, title, body, labels, state, createdAt } of issues.parse(input)) {
    if (state && state.toLowerCase() !== "open") continue;
    if (
      [title, ...labels].some((value) =>
        /ci:(nightly|weekly)-red|Post-deploy first-execution failure|Scheduled delivery incident/i.test(value),
      ) ||
      /^<!--\s*pharos-incident:(?:post-deploy-first-execution|cron-liveness|ops-stale-decisions)\s*-->/.test(body ?? "")
    )
      continue;
    const headers = body?.split(/\r?\n/).filter((line) => /^\s*Due:/i.test(line)) ?? [];
    const date = headers.length === 1 ? /^Due:[ \t]+(\d{4}-\d{2}-\d{2})[ \t]*$/.exec(headers[0])?.[1] : null;
    const due = z.iso.date().safeParse(date).success ? date : null;
    const reasons = [];
    if (headers.length && !due) reasons.push("Malformed Due header");
    if (
      !headers.length &&
      labels.some((label) => ["ops:calendar", "ops:followup", "ops:upstream-wait"].includes(label))
    )
      reasons.push("Missing Due header");
    if (due && due <= today) reasons.push(due === today ? "Due today" : "Overdue");
    if (labels.includes("ops:decision")) {
      if (!createdAt) reasons.push("Decision age unavailable");
      else if (now - Date.parse(createdAt) > 2 * 86_400_000) reasons.push("Decision pending over two days");
    }
    if (reasons.length) rows.push({ number, title, labels, due, reasons });
  }
  return rows.sort((a, b) => (a.due ?? "").localeCompare(b.due ?? "") || a.number - b.number);
}

export function runSweep(argv: string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      "issues-json": { type: "string" },
      today: { type: "string" },
      json: { type: "boolean" },
    },
  });
  if (values.help) return console.log("ops:due-sweep [--issues-json <file>] [--today <YYYY-MM-DD>] [--json]");
  const now = new Date();
  const today = String(values.today ?? now.toISOString().slice(0, 10));
  assertCliUsage(z.iso.date().safeParse(today).success, "Expected --today YYYY-MM-DD");
  const injected = values["issues-json"] !== undefined;
  const source = injected
    ? readFileSync(requireCliString(values["issues-json"], "--issues-json"), "utf8")
    : execFileSync(
        "gh",
        ["issue", "list", "--state", "open", "--limit", "10000", "--json", "number,title,body,state,labels,createdAt"],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      );
  const input: unknown = JSON.parse(source);
  if (!injected && Array.isArray(input) && input.length >= 10000) throw new Error("Open issue scan reached its limit");
  const rows = sweepIssues(input, today, values.today ? Date.parse(today) : now.getTime());
  console.log(
    values.json
      ? JSON.stringify({ today, rows })
      : renderMarkdownRows({
          headings: ["Issue", "Due", "Action"],
          rows,
          cells: (r) => [`#${r.number} ${r.title}`, r.due, r.reasons.join(", ")],
          empty: "No issues need triage.",
        }).join("\n"),
  );
}

runDirectCli(import.meta.url, () => runSweep(process.argv.slice(2)));
