import { CliUsageError, parseStrictCliArgs, runDirectCli } from "../../scripts/lib/cli-args.mjs";
import { buildChainRpcs } from "../src/lib/chain-registry";
import { probeDeploymentSupply } from "../src/lib/safety-score-v9/transfer-materiality-observer";
import { readAttributionEvidence as readFrax } from "../src/lib/safety-score-v9/sfrxusd-attribution-evidence";
import { readAttributionEvidence as readEthena } from "../src/lib/safety-score-v9/susde-attribution-evidence";
import { readAttributionEvidence as readTether } from "../src/lib/safety-score-v9/xaut-attribution-evidence";

const readers = [
  ["sfrxusd-frax", readFrax],
  ["susde-ethena", readEthena],
  ["xaut-tether", readTether],
] as const;

const usage = `Usage: node --import tsx worker/scripts/check-safety-score-attribution-evidence.ts --asset <id>
Assets: ${readers.map(([id]) => id).join(", ")}
Read current deployment balances and issuer evidence for one asset. Outputs diagnostic JSON only.
Partial observations cannot authorize a supply partition or change a published score.
`;

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { asset: { type: "string" } } });
  if (values.help) {
    process.stdout.write(usage);
    return;
  }
  const reader = readers.find(([id]) => id === values.asset);
  if (!reader) throw new CliUsageError(usage);
  const [assetId, readEvidence] = reader;
  const clockSec = Math.floor(Date.now() / 1000);
  const signal = AbortSignal.timeout(240_000);
  const observations = await probeDeploymentSupply(assetId, {
    scoringClockSec: clockSec,
    chainRpcs: buildChainRpcs(process.env.ALCHEMY_API_KEY, process.env.DRPC_API_KEY, {
      dwellirApiKey: process.env.DWELLIR_API_KEY,
    }),
    signal,
  });
  const evidence = await readEvidence({ clockSec, observations, signal });
  process.stdout.write(JSON.stringify({
    kind: "safety-score-attribution-research",
    assetId,
    clockSec,
    observations,
    evidence,
  }, null, 2) + "\n");
});
