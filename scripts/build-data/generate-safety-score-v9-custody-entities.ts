import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SCORING_CUSTODIAN_ROLES, type createCustodyEntityResolver } from "@shared/lib/entities/resolve";
import {
  CanonicalEntitiesFileSchema,
  EntityAliasesFileSchema,
  NonEntityDispositionsFileSchema,
} from "@shared/types/entities";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { syncGeneratedArtifacts } from "../lib/generated-artifacts";

const ROOT = resolve(import.meta.dirname, "../..");
const OUTPUT = "shared/data/safety-score-v9/custody-entities.generated.json";

export function buildCustodyEntities(root = ROOT): Parameters<typeof createCustodyEntityResolver>[0] {
  const read = (file: string): unknown => JSON.parse(readFileSync(resolve(root, "shared/data/entities", file), "utf8"));
  const { entities } = CanonicalEntitiesFileSchema.parse(read("entities.json"));
  const { aliases } = EntityAliasesFileSchema.parse(read("aliases.json"));
  const { dispositions } = NonEntityDispositionsFileSchema.parse(read("non-entity-dispositions.json"));
  const custody = (row: { surfaces: readonly string[] }) => row.surfaces.includes("custody-provider");
  return {
    // Explicit reserve slice IDs also resolve without any alias. Keep every eligible role.
    entities: entities.map(({ id, roles }) => ({ id, roles: roles.filter((role) => SCORING_CUSTODIAN_ROLES.has(role)) }))
      .filter(({ roles }) => roles.length > 0),
    // Scoped dispositions and ineligible bindings must still shadow global aliases.
    aliases: aliases.filter(custody).map(({ raw, scopeCoinIds, entityId, confidence, exposureLayer }) =>
      ({ raw, surfaces: ["custody-provider"], scopeCoinIds, entityId, confidence, exposureLayer })),
    dispositions: dispositions.filter(custody).map(({ raw, scopeCoinIds, disposition }) =>
      ({ raw, surfaces: ["custody-provider"], scopeCoinIds, disposition })),
  };
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { check: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, "Usage: node --import tsx scripts/build-data/generate-safety-score-v9-custody-entities.ts [--check]")) return;
  syncGeneratedArtifacts({
    artifacts: [{ path: resolve(ROOT, OUTPUT), contents: JSON.stringify(buildCustodyEntities(), null, 2) + "\n" }],
    check: values.check === true,
    staleMessage: "Stale V9 custody entities. Run npm run generate:safety-score-v9-evaluation-build.",
    currentMessage: "V9 custody entities are current.",
    writtenMessage: "Generated V9 custody entities.",
  });
});
