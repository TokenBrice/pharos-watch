import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { WeeklyContentSchema, type ChangelogEntry } from "@shared/types/editorial-content";
import { assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli } from "../lib/cli-args.mjs";
import { collectChangelogEntryFiles } from "./generate-changelog-registry";

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function weekRange(week: string) {
  const match = /^(\d{4})-W(\d{2})$/.exec(week);
  assertCliUsage(match, "Expected --week YYYY-Www");
  const jan4 = Date.parse(match[1] + "-01-04");
  const monday = jan4 + ((Number(match[2]) - 1) * 7 - ((new Date(jan4).getUTCDay() + 6) % 7)) * DAY;
  assertCliUsage(iso(monday + 3 * DAY).startsWith(match[1]), "Invalid ISO week");
  return { from: iso(monday), to: iso(monday + 6 * DAY) };
}

type Commit = ChangelogEntry["commits"][number];
const themes = {
  methodology: { label: "Methodology updates", tag: "feature" },
  data: { label: "Data coverage", tag: "coverage" },
  product: { label: "Product changes", tag: "feature" },
  engineering: { label: "Service reliability", tag: "infra" },
} as const;

function classify(message: string) {
  if (
    /\[skip ci\]/i.test(message) ||
    /^chore\((?:generated|deps[^)]*)\)/i.test(message) ||
    /\b(?:ratchet|test.corpus|doc.sync|refresh generated|update baseline|docs? cleanup)\b/i.test(message)
  )
    return "noise";
  if (/methodolog|scoring|safety score|pricing v\d/i.test(message)) return "methodology";
  if (
    /^(?:data\b|feat\(coverage\)|fix\(data\))/i.test(message) ||
    /stablecoin|catalog|reserves?|adapter|chain support/i.test(message)
  )
    return "data";
  if (
    /^(ci|chore|refactor|build|docs)(\(|:)/i.test(message) &&
    !/publish|page|release|deploy|public|policy|remove.*(page|view|card)/i.test(message)
  )
    return "noise";
  return /^(?:test|fix\(ci\)|ci|build)\b/i.test(message) || /deploy|release|pipeline/i.test(message)
    ? "engineering"
    : "product";
}

export function collectWeek(dateRange: ChangelogEntry["dateRange"], commits: Commit[]) {
  const groups: Record<keyof typeof themes | "noise", Commit[]> = {
    methodology: [],
    data: [],
    product: [],
    engineering: [],
    noise: [],
  };
  // Newest first. A re-land, revert, original sequence counts once.
  const paired = new Set<Commit>();
  const latest = new Set<string>();
  for (const [index, row] of commits.entries()) {
    const reverted = /^Revert "(.*)"$/.exec(row.message)?.[1];
    if (reverted && latest.has(reverted)) {
      const original = commits.slice(index + 1).find((item) => item.message === reverted && !paired.has(item));
      if (original) {
        paired.add(original);
        paired.add(row);
      }
    }
    latest.add(row.message);
  }
  const retained = commits.filter((row) => {
    const group = paired.has(row) ? "noise" : classify(row.message);
    groups[group].push(row);
    return group !== "noise";
  });
  const summary = Object.entries(themes).flatMap(([name, theme]) => {
    const rows = groups[name as keyof typeof themes];
    return rows.length ? [{ ...theme, description: rows[0].message.slice(0, 220) }] : [];
  });
  const draft = retained.length
    ? WeeklyContentSchema.parse({
        dateRange,
        headline: retained[0].message.slice(0, 120),
        summary,
        stats: { totalCommits: retained.length },
        commits: retained.slice(0, 20),
      })
    : null;
  return { dateRange, draft, groups, filtered: groups.noise.length };
}

function readWeek(range: ChangelogEntry["dateRange"]) {
  const log = execFileSync(
    "git",
    [
      "log",
      "--no-merges",
      "--abbrev=8",
      "--format=%h %s",
      "--since=" + range.from + "T00:00:00Z",
      "--until=" + range.to + "T23:59:59Z",
    ],
    { encoding: "utf8" },
  );
  return collectWeek(
    range,
    log
      .split("\n")
      .filter(Boolean)
      .map((line) => ({
        hash: line.slice(0, line.indexOf(" ")),
        message: line.slice(line.indexOf(" ") + 1),
      })),
  );
}

export function runChangelog(argv: string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      week: { type: "string" },
      since: { type: "string" },
      until: { type: "string" },
      json: { type: "boolean" },
    },
    conflicts: [
      ["week", "since"],
      ["week", "until"],
    ],
  });
  if (values.help)
    return console.log(
      "changelog:collect (--week YYYY-Www | --since YYYY-MM-DD --until YYYY-MM-DD) [--json]\nReview groups, headline and descriptions. Add 45–80 words of field notes.",
    );
  const range =
    typeof values.week === "string"
      ? weekRange(values.week)
      : { from: requireCliString(values.since, "--since"), to: requireCliString(values.until, "--until") };
  assertCliUsage(
    z.iso.date().safeParse(range.from).success &&
      z.iso.date().safeParse(range.to).success &&
      new Date(range.from).getUTCDay() === 1 &&
      Date.parse(range.to) - Date.parse(range.from) === 6 * DAY,
    "Expected one Monday through Sunday UTC week",
  );
  const warnings = [];
  let previous: ChangelogEntry | undefined;
  for (const file of collectChangelogEntryFiles()) {
    const entry = WeeklyContentSchema.parse(JSON.parse(readFileSync("src/data/changelogs/" + file, "utf8")));
    if (file !== entry.dateRange.to + ".json") throw new Error("Range mismatch in " + file);
    if (entry.dateRange.to === range.to) warnings.push("Revise existing " + file);
    if (entry.dateRange.to < range.from) previous = entry;
  }
  if (previous) {
    if (Date.parse(range.from) - Date.parse(previous.dateRange.to) > DAY)
      warnings.push("Missing weeks after " + previous.dateRange.to);
    const prior = readWeek(previous.dateRange).draft;
    if (
      prior?.stats.totalCommits !== previous.stats.totalCommits ||
      JSON.stringify(prior.commits) !== JSON.stringify(previous.commits)
    )
      warnings.push("Review previous manifest for " + previous.dateRange.to);
  }
  const report = readWeek(range);
  if (report.filtered > (report.draft?.stats.totalCommits ?? 0)) warnings.push("More than half of commits filtered");
  if (!report.draft) warnings.push("No qualifying commits");
  const cutoff = new Date();
  if (cutoff.getTime() < Date.parse(range.to) + DAY) warnings.push("Provisional through " + cutoff.toISOString());
  const path = "src/data/changelogs/" + range.to + ".json";
  if (values.json) console.log(JSON.stringify({ path, ...report, warnings }));
  else
    console.log(
      [
        "# Draft for " + path,
        ...warnings,
        "Add field notes and review suggested groups.",
        JSON.stringify(report.draft, null, 2),
        ...Object.entries(report.groups).flatMap(([name, rows]) => [
          "## " + name,
          ...rows.map((row) => "- " + row.hash + " " + row.message),
        ]),
      ].join("\n"),
    );
}

runDirectCli(import.meta.url, () => runChangelog(process.argv.slice(2)));
