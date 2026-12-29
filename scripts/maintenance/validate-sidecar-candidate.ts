import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { isCanonicalStablecoinId } from "@shared/lib/stablecoin-id";
import {
  StablecoinMetaAssetSchema, StablecoinMetaSourceAssetSchema, StablecoinMintAuthoritySidecarSchema,
  STABLECOIN_SOURCE_DOMAIN_FIELDS, STABLECOIN_SOURCE_DOMAIN_SCHEMAS, STABLECOIN_SOURCE_DOMAIN_VALUES,
  type StablecoinSourceDomain,
} from "@shared/lib/stablecoins/schema";
import { GENERATED_ARTIFACT_REGISTRY } from "../lib/automation-registry.mjs";
import { assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { PER_COIN_SOURCE_DIR, resolveMintAuthorityProofs, STABLECOIN_DOMAIN_SOURCE_DIR } from "../lib/stablecoin-catalog-sources";

const USAGE = `validate:sidecar-candidate --domain ${STABLECOIN_SOURCE_DOMAIN_VALUES.join("|")} --file <path> [--merged] [--json]
--merged validates the candidate alongside the base coin and all other authored domains.`;

function readJson(path: string, optional = false) {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Read failed for ${path}: ${error}`, { cause: error });
  }
}

const INLINE_MINT_PROOF_KEYS = new Set(["authorityGraph", "executionCertificates", "governedIssuance", "operationalIssuance"]);

function formatZodIssues(
  issues: Array<{ code?: string; keys?: PropertyKey[]; path: PropertyKey[]; message: string }>,
  domain: StablecoinSourceDomain,
  input: unknown,
) {
  const id = typeof input === "object" && input !== null && "id" in input && typeof (input as { id?: unknown }).id === "string"
    ? (input as { id: string }).id
    : "<id>";
  return issues.map((issue) => {
    const field = issue.path.map(String).join(".") || "(root)";
    let reason = issue.message;
    const hasInlineProofKey = (Array.isArray(issue.keys) && issue.keys.some((key) => INLINE_MINT_PROOF_KEYS.has(String(key))))
      || [...INLINE_MINT_PROOF_KEYS].some((key) => reason.includes(`"${key}"`));
    if (domain === "mint-authority" && issue.path[0] === "mintAuthority" && hasInlineProofKey) {
      reason = `${reason} (move machine proof blocks to ${STABLECOIN_DOMAIN_SOURCE_DIR}/mint-authority-proofs/${id}.json and reference it via mintAuthorityProofs)`;
    }
    return { field, reason };
  });
}

function mergeCandidate(domain: StablecoinSourceDomain, candidate: { id: string }, root: string) {
  const id = candidate.id;
  if (!isCanonicalStablecoinId(id)) throw new Error("Invalid asset ID");
  const base = StablecoinMetaSourceAssetSchema.parse(readJson(join(root, PER_COIN_SOURCE_DIR, id + ".json")));
  if (base.id !== id) throw new Error(`Base ID mismatch for ${id}`);
  const merged = { ...base };
  for (const key of STABLECOIN_SOURCE_DOMAIN_VALUES) {
    for (const field of STABLECOIN_SOURCE_DOMAIN_FIELDS[key]) {
      if (Object.hasOwn(base, field)) throw new Error(`${field} belongs in ${key}, not the base coin`);
    }
    if (key === domain) {
      Object.assign(merged, candidate);
      continue;
    }
    const data = readJson(join(root, STABLECOIN_DOMAIN_SOURCE_DIR, key, id + ".json"), true);
    if (data === undefined) continue;
    let resolved: unknown = data;
    if (key === "mint-authority") {
      StablecoinMintAuthoritySidecarSchema.parse(data);
      resolved = resolveMintAuthorityProofs(data, join(root, STABLECOIN_DOMAIN_SOURCE_DIR));
    }
    const patch = STABLECOIN_SOURCE_DOMAIN_SCHEMAS[key].parse(resolved);
    if (patch.id !== id) throw new Error(`${key} ID mismatch for ${id}`);
    Object.assign(merged, patch);
  }
  return StablecoinMetaAssetSchema.safeParse(merged);
}

export function validateSidecar(domain: StablecoinSourceDomain, input: unknown, merged = false, root = process.cwd()) {
  let resolvedInput = input;
  if (domain === "mint-authority") {
    const authored = StablecoinMintAuthoritySidecarSchema.safeParse(input);
    if (!authored.success) {
      return {
        domain,
        merged,
        valid: false,
        errors: formatZodIssues(authored.error.issues, domain, input),
      };
    }
    try {
      resolvedInput = resolveMintAuthorityProofs(input, join(root, STABLECOIN_DOMAIN_SOURCE_DIR));
    } catch (error) {
      return {
        domain,
        merged,
        valid: false,
        errors: [{ field: "mintAuthorityProofs", reason: error instanceof Error ? error.message : String(error) }],
      };
    }
  }
  const candidate = STABLECOIN_SOURCE_DOMAIN_SCHEMAS[domain].safeParse(resolvedInput);
  if (!candidate.success) {
    return {
      domain,
      merged,
      valid: false,
      errors: formatZodIssues(candidate.error.issues, domain, input),
    };
  }
  if (!merged) {
    return { domain, merged, valid: true, errors: [] };
  }
  const result = mergeCandidate(domain, candidate.data, root);
  return {
    domain,
    merged,
    valid: result.success,
    errors: result.error ? formatZodIssues(result.error.issues, domain, input) : [],
  };
}

export function runSidecar(argv: string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      domain: { type: "string" }, file: { type: "string" }, merged: { type: "boolean" }, json: { type: "boolean" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const domain = STABLECOIN_SOURCE_DOMAIN_VALUES.find((key) => key === values.domain);
  assertCliUsage(domain, "Invalid --domain");
  const file = requireCliString(values.file, "--file");
  const generated = GENERATED_ARTIFACT_REGISTRY.flatMap(({ outputPaths }) => outputPaths)
    .filter((output: string) => output.startsWith("shared/data/") && output.endsWith(".json"))
    .map((output: string) => basename(output));
  const resolvedBasename = existsSync(file) ? basename(realpathSync(file)) : null;
  assertCliUsage(!generated.includes(basename(file)) && (resolvedBasename === null || !generated.includes(resolvedBasename)),
    `Generated aggregate: ${file}. Use an authored per-asset shard or a standalone candidate`);
  const report = validateSidecar(domain, readJson(file), values.merged === true);
  console.log(values.json ? JSON.stringify(report) : report.valid ? "Valid sidecar"
    : report.errors.map((error) => error.field + " — " + error.reason).join("\n"));
  if (!report.valid) process.exitCode = 1;
}

runDirectCli(import.meta.url, () => runSidecar(process.argv.slice(2)), { label: "validate:sidecar-candidate", usage: USAGE });
