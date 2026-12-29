import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  getIndependentAssuranceManifest,
  IndependentAssuranceManifestSchema,
  reconcileIndependentAssuranceManifest,
  type IndependentAssuranceManifest,
} from "@shared/lib/independent-assurance";
import { ASSURANCE_RECONCILIATION_TOLERANCES } from "@shared/lib/independent-assurance-tolerances";
import { MANIFEST_SOURCES } from "../../shared/data/live-reserves/independent-assurance";
import { COMPILER_PROFILES } from "../lib/independent-assurance-profiles/registry";
import { verifyAssuranceProfile, verifyAssuranceRegistry } from "../lib/independent-assurance-profiles/verify";
import { CliUsageError, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { amountFromMatch, assertProfileText, prepareAssuranceExtractionText, type CompilerProfile } from "../lib/independent-assurance-profiles/shared";

const MANIFEST_DIR = resolve("shared/data/live-reserves/independent-assurance");
type CompilerProduct = keyof typeof COMPILER_PROFILES;
const PRODUCTS = Object.keys(COMPILER_PROFILES) as CompilerProduct[];

function extractText(pdfPath: string): { text: string; parserVersion: string; pageCount: number } {
  const text = execFileSync("pdftotext", ["-layout", pdfPath, "-"], { encoding: "utf8" });
  const version = spawnSync("pdftotext", ["-v"], { encoding: "utf8" });
  const versionOutput = `${version.stdout ?? ""}\n${version.stderr ?? ""}`;
  const parserVersion = versionOutput.match(/version\s+([^\s]+)/i)?.[1];
  if (!parserVersion) throw new Error("offline assurance compiler: could not determine pdftotext version");
  const info = execFileSync("pdfinfo", [pdfPath], { encoding: "utf8" });
  const pageCount = Number(info.match(/^Pages:\s+(\d+)/m)?.[1]);
  if (!Number.isSafeInteger(pageCount) || pageCount <= 0) throw new Error("offline assurance compiler: invalid PDF page count");
  return { text, parserVersion, pageCount };
}

function compile(pdfPath: string, config: CompilerProfile): IndependentAssuranceManifest {
  const bytes = readFileSync(pdfPath);
  const { text, parserVersion, pageCount } = extractText(pdfPath);
  const textSha256 = createHash("sha256").update(text).digest("hex");
  const reportSha256 = createHash("sha256").update(bytes).digest("hex");
  const extractionText = prepareAssuranceExtractionText(config, {
    reportSha256, reportByteLength: bytes.length, normalizedTextSha256: textSha256, pageCount, text,
  });
  assertProfileText(extractionText, config);
  const assets = config.assetRows.map((row) => ({
    code: row.code,
    label: row.label,
    amount: amountFromMatch(extractionText.match(row.pattern), row.label, config.normalizeAmount),
  }));
  const liabilities = config.liabilityRows.map((row) => ({
    code: row.code,
    label: row.label,
    amount: amountFromMatch(extractionText.match(row.pattern), row.label, config.normalizeAmount),
  }));
  const adjustments = (config.adjustments ?? []).map((row) => ({
    code: row.code,
    label: row.label,
    amount: amountFromMatch(extractionText.match(row.pattern), row.label, config.normalizeAmount),
    treatment: row.treatment,
    ...("kind" in row ? { kind: row.kind } : { alreadyNettedIntoAssets: row.alreadyNettedIntoAssets }),
  }));
  const manifest = IndependentAssuranceManifestSchema.parse({
    schemaVersion: 1,
    product: config.product,
    profile: config.profile,
    officialIndexUrl: config.officialIndexUrl,
    reportUrl: config.reportUrl,
    reportSha256,
    reportByteLength: bytes.length,
    reportDate: config.reportDate,
    reportAsOf: config.reportAsOf,
    reportTimeZone: config.reportTimeZone,
    ...(config.reportIssuedAt ? { reportIssuedAt: config.reportIssuedAt } : {}),
    attestor: config.attestor,
    ...(config.attestorIdentification ? { attestorIdentification: config.attestorIdentification } : {}),
    engagement: config.engagement,
    conclusion: config.conclusion,
    unit: config.unit,
    ...(config.nativeQuantityBasis ? { nativeQuantityBasis: config.nativeQuantityBasis } : {}),
    assets,
    liabilities,
    ...(adjustments.length > 0 ? { adjustments } : {}),
    reportedAssetTotal: config.reportedAssetTotal,
    computedAssetTotal: config.computedAssetTotal,
    reportedLiabilityTotal: config.reportedLiabilityTotal,
    extraction: {
      tool: config.reviewedImageExtraction?.tool ?? "Poppler pdftotext -layout",
      parserVersion,
      normalizedTextSha256: textSha256,
      pageCount,
    },
  });
  reconcileIndependentAssuranceManifest(manifest, ASSURANCE_RECONCILIATION_TOLERANCES[config.product]);
  return manifest;
}

runDirectCli(import.meta.url, () => {
  const { values: parsed } = parseStrictCliArgs(process.argv.slice(2), {
    conflicts: [["check", "write"]],
    options: {
      check: { type: "boolean", default: false },
      write: { type: "boolean", default: false },
      product: { type: "string" },
      pdf: { type: "string" },
      out: { type: "string" },
    },
  });
  if (writeCliHelpIfRequested(parsed, `Usage: node --import tsx scripts/maintenance/refresh-independent-assurance-reports.ts [--product <product>] --check
         node --import tsx scripts/maintenance/refresh-independent-assurance-reports.ts --product <${PRODUCTS.join("|")}> --pdf <report.pdf> [--check | --write] [--out <manifest.json>]`)) {
    return;
  }
  const values = parsed as { check: boolean; write: boolean; product?: string; pdf?: string; out?: string };

  function requireProduct(): CompilerProduct {
    const value = values.product;
    if (!value || !(PRODUCTS as readonly string[]).includes(value)) {
      throw new CliUsageError(`Use --product ${PRODUCTS.join("|")}`);
    }
    return value as CompilerProduct;
  }

  const checkOnly = values.check;
  const pdfPath = values.pdf;
  if (checkOnly && !pdfPath) {
    if (values.out) throw new CliUsageError("--out requires --pdf");
    const products = values.product ? [requireProduct()] : PRODUCTS;
    const differences = verifyAssuranceRegistry(COMPILER_PROFILES, MANIFEST_SOURCES);
    if (differences.length) throw new Error(differences.join("\n"));
    for (const product of products) {
      const manifest = getIndependentAssuranceManifest(product);
      const diffs = verifyAssuranceProfile(product, COMPILER_PROFILES[product], manifest);
      if (diffs.length) throw new Error(diffs.join("\n"));
      reconcileIndependentAssuranceManifest(manifest, ASSURANCE_RECONCILIATION_TOLERANCES[product]);
      console.log(`Validated ${product}: registered manifest, compiler profile, and reconciliation (no PDF re-extraction)`);
    }
    return;
  }
  const product = requireProduct();
  if (!pdfPath) throw new CliUsageError("Use --pdf /path/to/official-report.pdf");
  const compiled = compile(resolve(pdfPath), COMPILER_PROFILES[product]);
  const outputPath = values.out ?? resolve(MANIFEST_DIR, `${product.toLowerCase()}.json`);
  if (checkOnly) {
    const reviewed = getIndependentAssuranceManifest(product);
    if (JSON.stringify(compiled) !== JSON.stringify(reviewed)) {
      throw new Error(`Offline compilation differs from reviewed ${outputPath}; stop for review before writing`);
    }
    console.log(`Verified ${product}: ${compiled.reportSha256.slice(0, 12)}… ${compiled.reportByteLength} bytes`);
  } else if (values.write) {
    writeFileSync(outputPath, `${JSON.stringify(compiled, null, 2)}\n`);
    console.log(`Wrote ${outputPath}`);
  } else {
    console.log(JSON.stringify(compiled, null, 2));
    console.error("Candidate only. Pass --write explicitly after review.");
  }
});
