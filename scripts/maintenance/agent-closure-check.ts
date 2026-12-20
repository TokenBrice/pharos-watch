import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { parseStrictCliArgs, requireCliString, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const usage = `Usage: npm run agent:closure-check -- (--dir <campaign-dir> | --file <closure.json>) [--json | --render-md]
Validate a campaign manifest. --render-md prints CLOSURE.md to stdout.`;
const nonempty = z.string().trim().min(1);
const links = z.array(nonempty);
export const ClosureManifestSchema = z.strictObject({
  campaignId: nonempty,
  status: z.enum(["open", "settled"]),
  summary: nonempty,
  retentionOwner: nonempty,
  artifacts: links,
  issues: z.array(z.strictObject({
    number: z.number().int().positive(),
    labels: links,
    evidenceLinks: links.optional(),
  })),
  pendingChecks: links,
  evidenceLinks: links,
}).refine((manifest) => manifest.status !== "settled" || !manifest.pendingChecks.length, {
  message: "Settled campaigns cannot have pending checks", path: ["pendingChecks"],
});
export type ClosureManifest = z.infer<typeof ClosureManifestSchema>;

export function checkClosure(file: string, root = process.cwd()) {
  const manifest = ClosureManifestSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  const repo = realpathSync(root);
  const campaign = realpathSync(dirname(file));
  const scratch = resolve(repo, "agents");
  function outside(path: string) {
    const rel = relative(repo, path);
    return rel.startsWith("..") || isAbsolute(rel);
  }
  const localLinks = new Set<string>();
  const errors: string[] = [];
  function check(link: string, durable = false) {
    if (/^https?:\/\//i.test(link) && URL.canParse(link)) return;
    const path = link.split(/[?#]/)[0]!;
    if (!path || isAbsolute(path) || /^[a-z]+:/i.test(path) || path.includes("\\")) {
      errors.push(`Expected a relative path or HTTP(S) URL: ${link}`);
      return;
    }
    try {
      const local = resolve(campaign, path);
      const fromRoot = resolve(repo, path);
      // Keep campaign-local names and the existing checkout-relative docs and agents conventions.
      const preferRoot = /^(?:\.\/)?(?:agents|docs)\//.test(path);
      const resolved = !preferRoot && !outside(local) && existsSync(local) ? local : fromRoot;
      if (outside(resolved)) {
        errors.push(`Link outside repository: ${link}`);
        return;
      }
      const target = realpathSync(resolved);
      if (outside(target)) {
        errors.push(`Link outside repository: ${link}`);
        return;
      }
      localLinks.add(target);
      if (durable && [target, resolved].some((p) => p === scratch || p.startsWith(scratch + sep))) {
        errors.push(`ops:* evidence must survive scratch cleanup: ${link}`);
      }
    } catch {
      errors.push(`Missing or unreadable link: ${link}`);
    }
  }
  for (const link of manifest.artifacts) check(link);
  const ops = (labels: string[]) => labels.some((label) => label.startsWith("ops:"));
  for (const link of manifest.evidenceLinks) check(link, manifest.issues.some(({ labels }) => ops(labels)));
  for (const issue of manifest.issues) {
    for (const link of issue.evidenceLinks ?? []) check(link, ops(issue.labels));
  }
  return { manifest, errors, localLinks };
}

export function renderClosure(manifest: ClosureManifest): string {
  const section = (title: string, items: string[]) => items.length
    ? [`## ${title}`, "", ...items.map((item) => `- ${item}`), ""] : [];
  return [
    `# ${manifest.campaignId} — ${manifest.status}`, "", manifest.summary, "",
    `Retention owner: ${manifest.retentionOwner}`, "",
    ...section("Pending checks", manifest.pendingChecks.length ? manifest.pendingChecks : ["None"]),
    ...section("Issues", manifest.issues.map(({ number, labels, evidenceLinks }) =>
      [`#${number}`, ...labels, ...(evidenceLinks ?? [])].join(" · "))),
    ...section("Retained artifacts", manifest.artifacts),
    ...section("Evidence", manifest.evidenceLinks),
  ].join("\n");
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { file: { type: "string" }, dir: { type: "string" }, json: { type: "boolean" }, "render-md": { type: "boolean" } },
    conflicts: [["file", "dir"], ["json", "render-md"]],
  });
  if (writeCliHelpIfRequested(values, usage)) return;
  const file = typeof values.file === "string" ? resolve(values.file) : resolve(requireCliString(values.dir, "--dir"), "closure.json");
  try {
    const { manifest, errors } = checkClosure(file);
    if (errors.length) throw new Error(errors.join("\n"));
    if (values.json) console.log(JSON.stringify({ ok: true, manifest }));
    else if (values["render-md"]) process.stdout.write(renderClosure(manifest));
    else console.log(`${relative(process.cwd(), file)}: ${manifest.status} (${manifest.pendingChecks.length} pending)`);
  } catch (error) {
    if (!values.json) throw error;
    console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    process.exitCode = 1;
  }
}, { usage });
