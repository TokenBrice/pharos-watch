import { jsonRpcCall, JsonRpcError } from "./json-rpc-client";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { EXTRA_FALLBACK_RPC_URLS, PUBLIC_RPC_URLS, SUPPLY_RPC_DEFAULTS } from "@shared/lib/chain-rpc-registry";
import { canonicalEvmAddress, isEvmAddress } from "@shared/lib/evm-address";
import { STATUS_ALLOWED_FUTURE_SKEW_SEC } from "@shared/lib/status-thresholds";
import { isRecord } from "@shared/lib/type-guards";
import { CHAIN_META } from "@shared/types/chain-identity";
import { toFunctionSelector, zeroHash } from "viem";
import type { Comparison, Finding } from "./registry-drift-types";
import { resolvePinnedProvider } from "./pinned-rpc-providers.mjs";
import {
  parseSolanaMint, recordedMinDelay, recordedRoles, SOLANA_CLOCK, SOLANA_OPERATORS, solanaAuthorities, type RoleFact, type SolanaFact,
} from "./registry-control-authorities";

const TIME_LIMIT_MS = 10 * 60_000;
/** Limit each audit independently, including retries. */
const REQUEST_LIMIT = 15_000;
const WORKERS_PER_CHAIN = 4;
/** An operator whose latest block is older shows past controls. Working chains were at most two minutes behind on 2026-12-24. */
const MAX_BLOCK_AGE_MS = 60 * 60_000;
/** A run that could not read this share of the recorded values may not end clean. */
const UNREAD_LIMIT = 0.25;
export const belowComparisonFloor = (compared: number, expected: number) => compared < expected * (1 - UNREAD_LIMIT);

/** Keyless endpoints that reviewed records or readers already use and the shared registry leaves out. */
const EXTRA_OPERATORS: Readonly<Record<string, string>> = {
  ethereum: "https://gateway.tenderly.co/public/mainnet",
  arbitrum: "https://arbitrum-one-rpc.publicnode.com",
  avalanche: "https://avalanche-c-chain-rpc.publicnode.com",
  bsc: "https://bsc-rpc.publicnode.com",
  celo: "https://celo-rpc.publicnode.com",
  gnosis: "https://gnosis-rpc.publicnode.com",
  "polygon-zkevm": "https://polygon-zkevm.drpc.org",
  xdc: "https://rpc.ankr.com/xdc",
};

// EIP-1967 slots, then the older OpenZeppelin slots that Circle's and Paxos's proxies still use.
const IMPLEMENTATION_SLOTS = ["0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc", "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3"];
const ADMIN_SLOTS = ["0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103", "0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b"];
const BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";
const ZERO_ADDRESS = `0x${"0".repeat(40)}`;
const SELECTORS = { delay: "0x6a42b8f8", getMinDelay: "0xf27a0c92", getOwners: "0xa0e67e2b", getThreshold: "0xe75235b8", implementation: "0x5c60da1b", owner: "0x8da5cb5b" } as const;

export interface RecordedControl {
  label?: string;
  evidence?: string;
  timelockDelaySec?: number;
  chain?: string;
  address?: string;
  controllerChain?: string;
  controllerAddress?: string;
  deploymentRefs?: readonly string[];
  routeRefs?: readonly string[];
  authorityType?: string;
  threshold?: number;
  signerCount?: number;
  safe?: { threshold?: number; owners?: readonly string[] };
}
export interface ControlledCoin {
  id: string;
  symbol?: string;
  contracts?: readonly { chain: string; address: string }[];
  mintAuthority?: {
    controls?: readonly RecordedControl[];
    upgradeability?: Partial<Record<"deploymentRefs" | "proxyAddresses" | "implementationAddresses" | "adminAddresses", readonly string[]>>;
  };
  bridgeRouteRisk?: { controls?: readonly RecordedControl[] };
}

export type ControlFact = "safe" | "implementation" | "admin" | "admin-owner" | "owner" | "min-delay" | RoleFact | SolanaFact;
export interface ContractState {
  safe?: { threshold: number; owners: readonly string[] } | null;
  implementation?: string | null;
  admin?: string | null;
  adminOwner?: string | null;
  owner?: string | null;
  /** Seconds. Zero is a reading; null means the contract has no such getter. */
  minDelay?: number | null;
  roles?: Partial<Record<RoleFact, boolean | null>>;
  /** Undefined when the account is not a token mint, null when the authority is revoked. */
  mintAuthority?: string | null;
  freezeAuthority?: string | null;
  /** Facts whose getter the operator showed not to exist. A revert or a malformed answer proves nothing and is never listed. */
  absent?: ReadonlySet<ControlFact>;
}
const isRoleFact = (fact: ControlFact): fact is RoleFact => fact.startsWith("role-");
/**
 * Compares one recorded value: true when it holds, a text when it differs, false when the record names it only elsewhere,
 * null when the contract has none, and an empty text when a value that should exist reads as empty or zero.
 */
interface Claim { key: string; chain: string; address: string; fact: ControlFact; judge: (state: ContractState) => boolean | string | null }
/** Throws when the operator gave no answer. */
type ControlReader = (url: string, address: string, facts: ReadonlySet<ControlFact>, chain: string) => Promise<ContractState>;

const evmAddresses = (values: readonly string[] | undefined) => (values ?? []).filter(isEvmAddress).map((value) => value.toLowerCase());
const listed = (values: readonly string[]) => `${values.slice(0, 3).join(", ")}${values.length > 3 ? ` and ${values.length - 3} more` : ""}`;

function controlClaims(coins: readonly ControlledCoin[]): { claims: Claim[]; withoutChain: number; withoutOwner: number; ambiguous: number; withoutDelay: number; unclearRoles: number; withoutAuthority: number; unclearAuthorities: number } {
  const claims = new Map<string, Claim>();
  let ambiguous = 0;
  let withoutChain = 0;
  let withoutOwner = 0;
  let [withoutDelay, unclearRoles, withoutAuthority, unclearAuthorities] = [0, 0, 0, 0];
  for (const coin of coins) {
    const claim = (contract: string, fact: ControlFact, judge: Claim["judge"]) => {
      const [chain, address] = contract.split(":") as [string, string];
      // Mint and bridge records of one Safe may differ, so the contract must match both.
      const key = `${coin.id}:${contract}:${fact}`;
      const earlier = claims.get(key)?.judge;
      claims.set(key, { key, chain, address, fact, judge: earlier ? (state) => { const first = earlier(state); return first === true ? judge(state) : first; } : judge });
    };
    const upgrade = coin.mintAuthority?.upgradeability;
    const deployments = (refs: readonly string[] | undefined) => (refs ?? []).map((ref) => ref.toLowerCase()).filter((ref) => isEvmAddress(ref.split(":")[1]));
    const covered = deployments(upgrade?.deploymentRefs);
    const contracts = new Set([...covered, ...deployments(coin.contracts?.map((row) => `${row.chain}:${row.address}`))]);
    const chains = [...new Set([...contracts].map((ref) => ref.split(":")[0]!))];

    const controls = [...coin.mintAuthority?.controls ?? [], ...coin.bridgeRouteRisk?.controls ?? []].flatMap((control) => {
      const address = canonicalEvmAddress(control.address ?? control.controllerAddress);
      const refs = deployments(control.deploymentRefs ?? control.routeRefs);
      const stated = control.chain ?? control.controllerChain;
      const on = stated && stated !== "multichain" ? [stated] : [...new Set(refs.map((ref) => ref.split(":")[0]!))];
      return address ? [{ control, address, refs, on }] : [];
    });
    const solana = solanaAuthorities(coin);
    withoutAuthority += solana.unrecorded;
    unclearAuthorities += solana.unclear;
    for (const { mint, fact, judge } of solana.claims) {
      claim(`solana:${mint}`, fact, (state) => judge(fact === "mint-authority" ? state.mintAuthority : state.freezeAuthority));
    }
    for (const { control, address, refs, on } of controls) {
      // A delay on another kind of control belongs to a contract that the record names only in prose.
      if (control.authorityType === "timelock") {
        const recorded = recordedMinDelay(control);
        if (recorded == null) withoutDelay += on.length;
        else for (const chain of on) claim(`${chain}:${address}`, "min-delay", ({ minDelay }) => minDelay == null ? null
          : minDelay === recorded || `minimum delay is ${minDelay} s, recorded ${recorded} s`);
      }
      const { roles, unclear } = recordedRoles(control, address, refs, on, coin.symbol);
      unclearRoles += unclear;
      for (const { contract, fact } of roles) claim(contract, fact, (state) => {
        const held = state.roles?.[fact];
        return held == null ? null : held || `${address} no longer holds ${fact.slice(5, -43)}`;
      });
      const threshold = control.threshold ?? control.safe?.threshold;
      const signers = control.signerCount ?? control.safe?.owners?.length;
      const recordedOwners = evmAddresses(control.safe?.owners);
      // A Safe recorded under a timelock is the timelock's proposer, not the contract at this address.
      if (!threshold || !signers || control.authorityType === "timelock" || (control.authorityType !== "safe" && !control.safe)) continue;
      for (const chain of on) claim(`${chain}:${address}`, "safe", ({ safe }) => {
        if (!safe) return "";
        const added = safe.owners.filter((owner) => recordedOwners.length && !recordedOwners.includes(owner));
        if (safe.threshold === threshold && safe.owners.length === signers && !added.length) return true;
        const gone = recordedOwners.filter((owner) => !safe.owners.includes(owner));
        return `Safe is ${safe.threshold} of ${safe.owners.length}, recorded ${threshold} of ${signers}${added.length ? `; new signers ${added.join(", ")}` : ""}${gone.length ? `; gone ${gone.join(", ")}` : ""}`;
      });
    }

    const proxies = upgrade?.proxyAddresses?.map((value) => value.toLowerCase()) ?? [];
    const adminsByContract = new Map<string, string[]>();
    // Parallel arrays refer to proxy positions, not the order of the deployment
    // roster. Never zip filtered arrays: a non-EVM entry would shift every later match.
    const scoped = (contract: string, values: readonly string[] | undefined) => {
      if (!values?.length) return [];
      const unique = new Set(values.map((value) => value.toLowerCase()));
      if (unique.size === 1) return evmAddresses([...unique]);
      const proxy = contract.split(":")[1]!;
      const index = proxies.indexOf(proxy);
      if (values.length === proxies.length && index === proxies.lastIndexOf(proxy)
        && covered.filter((ref) => ref.endsWith(`:${proxy}`)).length <= 1) {
        return evmAddresses(values.slice(index, index + 1));
      }
      // The same proxy address can be deployed on multiple chains. Only a
      // deployment-aligned list can disambiguate these rows.
      const refs = upgrade?.deploymentRefs?.map((ref) => ref.toLowerCase()) ?? [];
      if (values.length === refs.length && refs.includes(contract)
        && (refs.every((ref) => ref.endsWith(`:${proxy}`)) || refs.every((ref, i) => ref.endsWith(`:${proxies[i]}`)))) {
        return evmAddresses([values[refs.indexOf(contract)]!]);
      }
      ambiguous++;
      return [];
    };
    for (const proxy of new Set(evmAddresses(proxies))) {
      const at = covered.filter((ref) => ref.endsWith(`:${proxy}`));
      // Other chains may run another implementation, so only a coin on a single chain settles an unlisted proxy.
      if (!at.length && chains.length === 1) at.push(`${chains[0]}:${proxy}`);
      if (!at.length) withoutChain += 1;
      for (const contract of at) {
        const implementations = scoped(contract, upgrade?.implementationAddresses);
        const admins = scoped(contract, upgrade?.adminAddresses);
        adminsByContract.set(contract, admins);
        if (implementations.length) claim(contract, "implementation", ({ implementation }) => !implementation ? ""
          : implementations.includes(implementation) || `implementation is ${implementation}, recorded ${listed(implementations)}`);
        // Records name the ProxyAdmin contract or the account that owns it.
        if (admins.length) claim(contract, "admin", ({ admin, adminOwner }) => !admin ? null
          : admins.includes(admin) || (adminOwner != null && admins.includes(adminOwner))
            || `proxy admin is ${admin}${adminOwner ? ` owned by ${adminOwner}` : ""}, recorded ${listed(admins)}`);
      }
    }

    const record = JSON.stringify([coin.mintAuthority, coin.bridgeRouteRisk]).toLowerCase();
    const shortened = [...record.matchAll(/(0x[0-9a-f]+)(?:\.{2,}|…)([0-9a-f]*)/g)].filter(([, head, tail]) => `${head}${tail}`.length >= 10);
    const mentioned = (owner: string) => record.includes(owner) || shortened.some(([, head, tail]) => owner.startsWith(head!) && owner.endsWith(tail!));
    for (const contract of contracts) {
      const chain = contract.split(":")[0]!;
      const named: string[] = controls.filter(({ on, refs }) => on.includes(chain) && refs.includes(contract)).map(({ address }) => address);
      if (!named.length) { withoutOwner += 1; continue; }
      const judgeOwner = (label: string, owner: string | null | undefined) => {
        if (!owner) return null;
        if (named.includes(owner) || adminsByContract.get(contract)?.includes(owner)) return true;
        if (owner === ZERO_ADDRESS) return "";
        // An address that only another control or the prose names, sometimes shortened, is neither a recorded owner nor a new one.
        return !mentioned(owner) && `${label} is ${owner}, not named in the record`;
      };
      claim(contract, "owner", ({ owner }) => judgeOwner("owner()", owner));
      claim(contract, "admin-owner", ({ adminOwner }) => judgeOwner("proxy admin owner()", adminOwner));
    }
  }
  return { claims: [...claims.values()], withoutChain, withoutOwner, ambiguous, withoutDelay, unclearRoles, withoutAuthority, unclearAuthorities };
}

/** Keyless endpoints of different operators, in registry order. */
export async function publicOperators(chain: string): Promise<string[]> {
  if (chain === "solana") return [...SOLANA_OPERATORS];
  if (CHAIN_META[chain]?.type !== "evm") return [];
  const supply = (SUPPLY_RPC_DEFAULTS as Readonly<Record<string, { rpcUrl: string; fallbackRpcUrl?: string }>>)[chain];
  const research = await Promise.all(["public", "drpc"].map((provider) => resolvePinnedProvider(chain, provider)));
  const urls = [PUBLIC_RPC_URLS[chain], supply?.rpcUrl, supply?.fallbackRpcUrl, ...EXTRA_FALLBACK_RPC_URLS[chain] ?? [], EXTRA_OPERATORS[chain],
    ...research.flatMap((row) => row && !row.credential ? [row.endpoint] : [])].filter((url) => url !== undefined);
  return [...Map.groupBy(urls, (url) => new URL(url).host.split(".").slice(-2).join(".")).values()].map(([first]) => first!);
}

export function isCurrentObservation(seconds: number, now = Date.now()): boolean {
  const age = now - seconds * 1000;
  return Number.isSafeInteger(seconds) && age >= -STATUS_ALLOWED_FUTURE_SKEW_SEC * 1000 && age < MAX_BLOCK_AGE_MS;
}

const quantity = (value: unknown): value is string =>
  typeof value === "string" && /^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value) && Number.isSafeInteger(Number(value));

export function matchesDriftChain(chain: string, id: unknown): boolean {
  return quantity(id) && Number(id) === CHAIN_META[chain]?.evmChainId;
}

export function parseDriftBlock(result: unknown) {
  if (!isRecord(result)) return;
  const { number, hash, timestamp } = result;
  if (!quantity(number) || !quantity(timestamp) || typeof hash !== "string" ||
    !/^0x[0-9a-f]{64}$/i.test(hash) || hash.toLowerCase() === zeroHash) return;
  return { number: number.toLowerCase(), hash: hash.toLowerCase(), timestamp: timestamp.toLowerCase() };
}

/**
 * How operators word a contract's own refusal: the revert forms were read from public endpoints on 2026-12-28, the opcode
 * and "VM execution error" forms were accepted before. Any other error says nothing about the contract.
 */
const REVERT = /^(?:(?:evm: )?(?:execution reverted|invalid opcode)\b|VM Exception while processing transaction: (?:transaction )?revert|VM execution error\b|message execution failed \(exit=\[33\]|opcode 0x[0-9a-f]+ not defined)/i;

/** Public JSON-RPC transport for the scheduled control and supply comparisons. */
export function createDriftRpc(fetchImpl: typeof fetch, retryDelayMs: number, timeLimitMs = TIME_LIMIT_MS) {
  const limit = AbortSignal.timeout(timeLimitMs);
  let requests = 0;
  /** Null when the contract rejects the call. */
  return async <T>(url: string, method: string, params: unknown[], parse: (result: unknown) => T | undefined): Promise<T | null> => {
    for (let attempt = 1; ; attempt++) {
      if (limit.aborted || ++requests > REQUEST_LIMIT) throw new Error("control-read-limit");
      try {
        const result = await jsonRpcCall(url, method, params, { fetchImpl, signal: limit, userAgent: "registry-drift-check/1" });
        const value = parse(result);
        if (value !== undefined) return value;
      } catch (error) {
        if (method === "eth_call" && error instanceof JsonRpcError && REVERT.test(error.message)) return null;
      }
      if (attempt === 3) throw new Error("control-read-failed");
      await delay(attempt * retryDelayMs);
    }
  };
}

export function createControlReader(fetchImpl: typeof fetch = fetch, timeLimitMs = TIME_LIMIT_MS, retryDelayMs = 1_000): ControlReader {
  const request = createDriftRpc(fetchImpl, retryDelayMs, timeLimitMs);
  const rpc = (url: string, method: string, params: unknown[]) => request(url, method, params, (result) => {
    const value = method === "eth_getBlockByNumber" ? parseDriftBlock(result)?.timestamp : result;
    if (typeof value !== "string" || !/^0x[0-9a-f]*$/i.test(value)) return undefined;
    // An empty "0x" is an answer to a call. Every queried storage slot, including an empty one, must encode an address.
    if (method === "eth_getStorageAt" && !/^0x0{24}[0-9a-f]{40}$/i.test(value)) return undefined;
    // Normalize the entire word so both 0x and 0X have the same empty-call and zero-role semantics.
    return (method === "eth_call" || method === "eth_getCode") && value.length % 2 !== 0 ? undefined : value.toLowerCase();
  });
  const asWord = (word: string | null) => word && /^0x[0-9a-f]{64}$/i.test(word) ? word : null;
  const asAddress = (word: string | null, allowZero = false) => word && /^0x0{24}[0-9a-f]{40}$/i.test(word) ? canonicalEvmAddress(`0x${word.slice(-40)}`, { allowZero }) : null;
  const blockTimes = new Map<string, ReturnType<typeof rpc>>();
  return async (url, address, facts, chain) => {
    if (facts.has("mint-authority") || facts.has("freeze-authority")) {
      const answer = await request(url, "getMultipleAccounts", [[SOLANA_CLOCK, address], { encoding: "jsonParsed", commitment: "finalized" }], parseSolanaMint);
      if (!answer || !isCurrentObservation(answer.timestamp)) throw new Error("control-read-stale");
      return answer.mint ? { mintAuthority: answer.mint.mintAuthority, freezeAuthority: answer.mint.freezeAuthority } : {};
    }
    const key = `${chain}:${url}`;
    if (!blockTimes.has(key)) blockTimes.set(key, rpc(url, "eth_chainId", []).then((id) => {
      if (!matchesDriftChain(chain, id)) throw new Error("control-read-wrong-chain");
      return rpc(url, "eth_getBlockByNumber", ["latest", false]);
    }));
    if (!isCurrentObservation(Number(await blockTimes.get(key)))) throw new Error("control-read-stale");
    const ask = (to: string, data: string) => rpc(url, "eth_call", [{ to, data }, "latest"]);
    const call = (to: string, selector: keyof typeof SELECTORS) => ask(to, SELECTORS[selector]);
    const slot = async (position: string) => asAddress(await rpc(url, "eth_getStorageAt", [address, position, "latest"]));
    const state: ContractState = {};
    const absent = new Set<ControlFact>();
    if (facts.has("safe")) {
      const threshold = Number(asWord(await call(address, "getThreshold")) ?? NaN);
      const encoded = (await call(address, "getOwners"))?.slice(2) ?? "";
      const [offset, count, ...words] = encoded.match(/.{64}/g) ?? [];
      const owners = words.map((word) => asAddress(`0x${word}`)).filter((owner) => owner !== null);
      const complete = Number(`0x${offset}`) === 32 && encoded.length % 64 === 0 && words.length === Number(`0x${count}`)
        && new Set(owners).size === words.length;
      state.safe = complete && threshold > 0 && threshold <= owners.length ? { threshold, owners } : null;
    }
    if (facts.has("implementation")) {
      state.implementation = await slot(IMPLEMENTATION_SLOTS[0]!) ?? await slot(IMPLEMENTATION_SLOTS[1]!)
        ?? asAddress(await call(await slot(BEACON_SLOT) ?? address, "implementation"));
    }
    if (facts.has("admin") || facts.has("owner")) {
      state.admin = await slot(ADMIN_SLOTS[0]!) ?? await slot(ADMIN_SLOTS[1]!);
      const adminOwner = state.admin && await call(state.admin, "owner");
      state.adminOwner = adminOwner && asAddress(adminOwner, true);
      // Two empty admin slots leave no proxy admin whose owner could be read. A recorded admin that reads empty stays unproven.
      if (!state.admin || adminOwner === "0x") absent.add("admin-owner");
    }
    if (facts.has("owner")) {
      const owner = await call(address, "owner");
      state.owner = asAddress(owner, true);
      if (owner === "0x") absent.add("owner");
    }
    if (facts.has("min-delay")) {
      const primary = await call(address, "getMinDelay");
      const answer = primary == null || primary === "0x" ? await call(address, "delay") : primary;
      const seconds = Number(asWord(answer) ?? NaN);
      state.minDelay = Number.isSafeInteger(seconds) ? seconds : null;
      if (primary === "0x" && answer === "0x") absent.add("min-delay");
    }
    for (const fact of [...facts].filter(isRoleFact)) {
      const [role, holder] = [fact.slice(5, -43), fact.slice(-40)];
      // The contract states its own role id. Hashing the name here would guess it.
      const getter = role === "DEFAULT_ADMIN_ROLE" ? zeroHash : await ask(address, toFunctionSelector(`${role}()`));
      if (getter === "0x") absent.add(fact);
      const id = asWord(getter);
      // Only DEFAULT_ADMIN_ROLE is zero. A zero from another getter would ask about the admin instead.
      const held = id && (id !== zeroHash || role === "DEFAULT_ADMIN_ROLE") && asWord(await ask(address, `0x91d14854${id.slice(2)}${holder.padStart(64, "0")}`));
      (state.roles ??= {})[fact] = held && BigInt(held) <= 1n ? BigInt(held) === 1n : null;
    }
    // An address without valid contract bytecode answers every call with "0x". That is a missing/non-contract, not a missing getter.
    const isContractBytecode = (value: string | null): boolean =>
      value !== null && value.length > 2 && value.length % 2 === 0 && /^0x[0-9a-f]+$/.test(value);
    const needsSubjectCode = [...absent].some((fact) => fact !== "admin-owner" || !state.admin);
    const subjectCode = needsSubjectCode ? await rpc(url, "eth_getCode", [address, "latest"]).catch(() => null) : null;
    if (needsSubjectCode && !isContractBytecode(subjectCode)) {
      for (const fact of [...absent]) if (fact !== "admin-owner" || !state.admin) absent.delete(fact);
    }
    if (absent.has("admin-owner") && state.admin) {
      const adminCode = await rpc(url, "eth_getCode", [state.admin, "latest"]).catch(() => null);
      if (!isContractBytecode(adminCode)) absent.delete("admin-owner");
    }
    if (absent.size) state.absent = absent;
    return state;
  };
}

/** The digest binds an accepted row to this one difference, so a later change is reported again. */
export const differenceKey = (subject: string, difference: string) => `${subject}#${createHash("sha256").update(difference).digest("hex").slice(0, 8)}`;
const claimOf = (findingKey: string) => findingKey.split("#")[0]!;

/** An operator that does not see the mint has not seen a revoked authority. */
const solanaValue = (authority: string | null | undefined) => authority === undefined ? "no mint" : authority;
/** What the operator showed. Two values may both be in the record, so verdicts alone cannot confirm each other. */
const observed = (fact: ControlFact, { safe, implementation, admin, adminOwner, owner, minDelay, roles, mintAuthority, freezeAuthority }: ContractState) => JSON.stringify(isRoleFact(fact) ? roles?.[fact] ?? null : {
  safe: safe && [safe.threshold, ...safe.owners.toSorted()], implementation, admin: [admin, adminOwner], "admin-owner": [admin ?? null, adminOwner ?? null], owner,
  "min-delay": minDelay, "mint-authority": solanaValue(mintAuthority), "freeze-authority": solanaValue(freezeAuthority),
}[fact] ?? null);

/**
 * A match needs one operator, or two when the open issue lists the value. A difference or an unexpected empty value is
 * read again from a second one. Two different values, or an empty value that no second operator confirms, count as not read.
 * Only a getter that two operators each show not to exist leaves the coverage floor. Reverts, malformed answers and values
 * that should exist but read empty stay in it.
 */
export async function compareControls(
  coins: readonly ControlledCoin[], earlier: readonly Finding[] = [], read: ControlReader = createControlReader(),
  operatorsOf: (chain: string) => Promise<string[]> = publicOperators,
): Promise<Comparison> {
  const { claims, withoutChain, withoutOwner, ambiguous, withoutDelay, unclearRoles, withoutAuthority, unclearAuthorities } = controlClaims(coins);
  const inIssue = new Set(earlier.map(({ key }) => claimOf(key)));
  const findings: Finding[] = [];
  const unread = new Map<string, string>();
  /** Without two equal answers that show a value, a finding in the open issue stays. */
  const unsettled = new Set(inIssue);
  let [compared, absent, unproven, elsewhere] = [0, 0, 0, 0];
  const judge = async (rows: readonly Claim[], operators: readonly string[]) => {
    const answers = new Map(rows.map((row) => [row, [] as { verdict: ReturnType<Claim["judge"]>; value: string; absent: boolean }[]]));
    const facts = new Set(rows.map((row) => row.fact));
    let answered = 0;
    for (const url of operators) {
      const state = await read(url, rows[0]!.address, facts, rows[0]!.chain).catch(() => null);
      if (!state) continue;
      for (const [row, seen] of answers) seen.push({ verdict: row.judge(state), value: observed(row.fact, state), absent: state.absent?.has(row.fact) === true });
      if (++answered === 2 || ![...answers].some(([{ key }, [first]]) => first?.verdict == null || typeof first.verdict === "string" || inIssue.has(key))) break;
    }
    for (const [row, [answer, second]] of answers) {
      const first = answer?.verdict;
      const empty = !first && first !== false;
      if (empty || second?.value !== answer?.value) unsettled.add(row.key);
      else unsettled.delete(row.key);
      if (first === undefined || (second === undefined ? empty : second.value !== answer?.value)) unread.set(row.key, row.chain);
      else if (first === null && answer?.absent && second?.absent) absent += 1;
      else if (empty) unproven += 1;
      else if (first === false) elsewhere += 1;
      else {
        compared += 1;
        if (first !== true) findings.push({ key: differenceKey(row.key, first), text: second === undefined ? `${first} (one operator)` : first });
      }
    }
  };
  await Promise.all([...Map.groupBy(claims, (row) => row.chain)].map(async ([chain, rows]) => {
    const operators = await operatorsOf(chain);
    // A failed role or delay read must not take the proxy and owner reads of the same contract with it.
    const queue = [...Map.groupBy(rows, (row) => `${row.address}:${isRoleFact(row.fact) || row.fact === "min-delay"}`).values()];
    await Promise.all(Array.from({ length: WORKERS_PER_CHAIN }, async () => {
      for (let next = queue.pop(); next; next = queue.pop()) await judge(next, operators);
    }));
  }));
  const notes = [
    unread.size ? `${unread.size} recorded values were not read (${[...new Set(unread.values())].sort().join(", ")})` : "",
    absent ? `${absent} have no such getter on chain, confirmed by two operators and left out of the coverage floor` : "",
    unproven ? `${unproven} reverted, were malformed or read empty, which proves no absence and counts against the floor` : "",
    elsewhere ? `${elsewhere} owners or authorities are named only elsewhere in the record` : "",
    withoutOwner ? `${withoutOwner} contracts have no recorded owner on their chain` : "",
    ambiguous ? `${ambiguous} upgrade values have no unambiguous deployment` : "",
    withoutDelay ? `${withoutDelay} timelocks have no single recorded delay` : "",
    unclearRoles ? `${unclearRoles} recorded role reads name no exact holder or contract` : "",
    withoutAuthority ? `${withoutAuthority} Solana mint or freeze authorities are not recorded` : "",
    unclearAuthorities ? `${unclearAuthorities} Solana mint or freeze authorities have no single recorded address` : "",
    withoutChain ? `${withoutChain} proxies are recorded without a chain` : "",
  ].filter(Boolean);
  return {
    compared, note: notes.join("; ") || undefined, findings: findings.sort((a, b) => a.key.localeCompare(b.key)),
    unread: (key) => unsettled.has(claimOf(key)) && !findings.some((finding) => finding.key === key),
    mostlyUnread: belowComparisonFloor(compared + elsewhere, claims.length + ambiguous - absent),
  };
}
