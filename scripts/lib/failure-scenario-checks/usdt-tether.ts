import { formatUnits, keccak256, parseAbi, zeroAddress } from "viem";
import type { Address } from "viem";
import type { ScenarioCheck, ScenarioCheckContext } from "./context";
import {
  compareEvidence,
  memoizeRead,
  readScenarioCodeHash,
  requireScenarioChain,
  scenarioDocumentWatch,
  scenarioSourceAddress,
  scenarioSourceBlock,
} from "./context";

const abi = parseAbi([
  "function owner() view returns (address)",
  "function required() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function deprecated() view returns (bool)",
  "function upgradedAddress() view returns (address)",
  "function basisPointsRate() view returns (uint256)",
  "function maximumFee() view returns (uint256)",
  "function decimals() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
]);

function redirectPath(context: ScenarioCheckContext, blockNumber: bigint) {
  return memoizeRead(context, `USDT redirect path at ${blockNumber}`, async () => {
    const { client } = requireScenarioChain(context);
    const token = scenarioSourceAddress(context.record, "token");
    const owner = await client.readContract({ address: token, abi, functionName: "owner", blockNumber });
    return {
      owner: owner.toLowerCase() as Address,
      tokenCodeHash: await readScenarioCodeHash(context, 1, token, blockNumber, keccak256, { allowEmpty: true }),
      ownerCodeHash: await readScenarioCodeHash(context, 1, owner, blockNumber, keccak256, { allowEmpty: true }),
    };
  });
}

const checks: readonly ScenarioCheck[] = [
  {
    id: "owner-threshold",
    label: "Reviewed issuer wallet owns the token and three confirmations still suffice",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const path = await redirectPath(context, blockNumber);
      const baseline = await redirectPath(context, scenarioSourceBlock(context, "token"));
      if (!baseline.ownerCodeHash) {
        return { verdict: "unavailable", reason: "The evidence-pin token owner has no contract code, so the reviewed issuer wallet cannot be confirmed." };
      }
      const pathDrift = compareEvidence(path, baseline, "The reviewed issuer wallet no longer owns Ethereum USDT, or the token or wallet runtime differs; three confirmations may no longer reach a redirect.");
      if (pathDrift.verdict === "changed") return pathDrift;
      const threshold = context.record.keyFigures.find((entry) => entry.label === "Ethereum issuer signing threshold")?.value.match(/^(\d+) of \d+$/);
      if (!threshold) return { verdict: "unavailable", reason: "Recorded Ethereum issuer signing threshold is missing" };
      const required = await client.readContract({ address: path.owner, abi, functionName: "required", blockNumber });
      if (required < 1n) return { verdict: "unavailable", reason: "Issuer wallet reported an invalid zero threshold" };
      return {
        verdict: required > BigInt(threshold[1]) ? "changed" : "holds",
        observed: { required: required.toString() },
        recorded: { maximumRequired: threshold[1] },
      };
    },
  },
  {
    id: "redirect-delay",
    label: "Immediate redirect path: token owner and runtimes",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context);
      // Neither the token nor the wallet is a proxy, so a delay, veto or replacement
      // check can only enter through a new owner or new runtime: any drift fails closed.
      return compareEvidence(await redirectPath(context, blockNumber), await redirectPath(context, scenarioSourceBlock(context, "token")),
        "Owner or runtime drift is the only route for a delay, veto or replacement check to enter this path; review the new path before deciding the falsifier is met.");
    },
  },
  {
    id: "signer-set",
    label: "Issuer wallet signer roster",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const wallet = scenarioSourceAddress(context.record, "owner-wallet");
      async function roster(at: bigint) {
        const signers = await client.readContract({ address: wallet, abi, functionName: "getOwners", blockNumber: at });
        if (signers.length === 0) throw new Error("Issuer wallet returned an empty signer roster");
        return signers.map((address) => address.toLowerCase()).sort();
      }
      return compareEvidence(await roster(blockNumber), await roster(scenarioSourceBlock(context, "token")));
    },
  },
  {
    id: "replacement-compatibility",
    label: "Legacy token deprecation and replacement pointer",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const token = scenarioSourceAddress(context.record, "token");
      const deprecated = await client.readContract({ address: token, abi, functionName: "deprecated", blockNumber });
      const upgradedAddress = await client.readContract({ address: token, abi, functionName: "upgradedAddress", blockNumber });
      return compareEvidence({ deprecated, upgradedAddress: upgradedAddress.toLowerCase() },
        { deprecated: false, upgradedAddress: zeroAddress }, "Review the active replacement before relying on the original settlement path.");
    },
  },
  {
    id: "ethereum-supply",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Ethereum contract supply" },
    label: "Ethereum USDT totalSupply",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const token = scenarioSourceAddress(context.record, "token");
      async function supply(at: bigint) {
        const supply = await client.readContract({ address: token, abi, functionName: "totalSupply", blockNumber: at });
        const decimals = await client.readContract({ address: token, abi, functionName: "decimals", blockNumber: at });
        return formatUnits(supply, Number(decimals));
      }
      return compareEvidence(await supply(blockNumber), await supply(scenarioSourceBlock(context, "token")), "Contract units include treasury and bridge inventory.");
    },
  },
  {
    id: "transfer-fees",
    kind: "figure",
    recordField: { collection: "exposure", label: "Other issuer powers" },
    label: "Transfer fees and deployed-source caps",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const token = scenarioSourceAddress(context.record, "token");
      const detail = context.record.exposure.find((entry) => entry.label === "Other issuer powers")?.detail;
      const caps = detail?.match(/(\d+) basis points and (\d+) USDT/);
      if (!caps) return { verdict: "unavailable", reason: "Recorded transfer-fee caps are missing" };
      async function fees(at: bigint) {
        const rate = await client.readContract({ address: token, abi, functionName: "basisPointsRate", blockNumber: at });
        const maximumFee = await client.readContract({ address: token, abi, functionName: "maximumFee", blockNumber: at });
        const decimals = await client.readContract({ address: token, abi, functionName: "decimals", blockNumber: at });
        const maxRate = BigInt(caps![1]);
        const maxFee = BigInt(caps![2]) * 10n ** decimals;
        return { basisPointsRate: rate.toString(), maximumFee: maximumFee.toString(), decimals: decimals.toString(), maximumRateCap: maxRate.toString(), maximumFeeCap: maxFee.toString(), withinCaps: rate <= maxRate && maximumFee <= maxFee, tokenCodeHash: await readScenarioCodeHash(context, 1, token, at, keccak256, { allowEmpty: true }) };
      }
      return compareEvidence(await fees(blockNumber), await fees(scenarioSourceBlock(context, "token")), "The reviewed legacy runtime limits transfer fees to 19 basis points and 49 USDT.");
    },
  },
  scenarioDocumentWatch("independent-recovery", "Independent guaranteed recovery",
    [{ sourceId: "terms", publisher: "Tether" }],
    "No tested independent recovery guarantee is recorded; RPC reads cannot establish guaranteed timely issuer recovery."),
  scenarioDocumentWatch("universal-redemption", "Universal cash redemption eligibility",
    [{ sourceId: "terms", publisher: "Tether" }, { sourceId: "fees", publisher: "Tether" }],
    "Manual document review required. Chain state does not establish verified-customer eligibility or the direct-redemption minimum."),
];

export default checks;
