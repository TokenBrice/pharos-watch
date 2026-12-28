import { isSolanaPublicKey } from "@shared/lib/solana-address";
import { isRecord } from "@shared/lib/type-guards";
import type { ControlledCoin, RecordedControl } from "./registry-control-drift";

export type RoleFact = `role-${string}-0x${string}`;
export type SolanaFact = "mint-authority" | "freeze-authority";

/** Keyless Solana endpoints that reviewed records already use. Two operators, so each difference can be confirmed. */
export const SOLANA_OPERATORS = ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"] as const;
export const SOLANA_CLOCK = "SysvarC1ock11111111111111111111111111111111";
const TOKEN_PROGRAMS = new Map([
  ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "spl-token"],
  ["TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", "spl-token-2022"],
]);
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const ROLE_STATEMENT = /hasRole\(([^()]{1,200})\)\s*(?:=|returned|was|is)\s*(true|false)\b/gi;

/**
 * The delay the contract itself reported. `timelockDelaySec` is the shortest way around the timelock, so a review that
 * found a bypass records zero there and the contract's own value in its evidence. Null when the evidence names several.
 */
export function recordedMinDelay({ evidence = "", timelockDelaySec }: RecordedControl): number | null | undefined {
  const stated = new Set([...evidence.matchAll(/\b(?:getMinDelay(?:\(\))?|delay\(\))\s*(?:=|is|was|returned|returns|remains)?\s*(\d[\d,]*)(?:s\b|\b)(?![.\d]*\s*(?:hour|day|minute|h\b|d\b))/g)]
    .map(([, seconds]) => Number(seconds!.replaceAll(",", ""))));
  if (stated.size > 1) return null;
  const seconds = [...stated][0] ?? timelockDelaySec;
  return seconds != null && Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : null;
}

/**
 * Role grants that a review states in full: role, this control as holder, and the contract asked. Anything the sentence
 * leaves open is counted, not guessed, because the same role name exists on tokens, portals and adapters.
 */
export function recordedRoles({ evidence = "", authorityType }: RecordedControl, holder: string, refs: readonly string[], chains: readonly string[], symbol?: string) {
  const roles: { contract: string; fact: RoleFact }[] = [];
  const statements = [...evidence.matchAll(ROLE_STATEMENT)].map(({ 0: { length }, 1: args = "", 2: answer = "", index }) => {
    // The first argument may carry the role id: "MINTER_ROLE=0x9f2d...".
    const [role = "", subject = ""] = args.split(",").map((value) => value.split("=")[0]!.trim());
    return { role, subject, held: answer.toLowerCase() === "true", before: evidence.slice(0, index), after: evidence.slice(index + length, index + length + 120) };
  });
  const denied = new Set(statements.filter(({ held }) => !held).map(({ role }) => role));
  const tokens = refs.filter((ref) => ref.startsWith(`${chains[0]}:`));
  for (const { role, subject, before, after } of statements) {
    const own = subject.toLowerCase() === holder || /^this [\w ]+$/i.test(subject) || (subject === "Safe" && authorityType === "safe");
    const target = /^ on [\w -]{0,60}?(0x[0-9a-f]{40})\b/i.exec(after)?.[1];
    const onSymbol = !!symbol && after.startsWith(` on ${symbol}`) && /^(?:$|[.,;:]| (?:and|at|with)\b)/.test(after.slice(4 + symbol.length));
    const onToken = /^ on /.test(after) ? onSymbol || /^ on (?:the )?token(?:[.,;:]| (?:and|at|with)\b)/i.test(after) : /\btoken(?: returned)?[ .]$/i.test(before);
    const contract = target ? `${chains[0]}:${target.toLowerCase()}` : onToken && tokens.length === 1 ? tokens[0] : undefined;
    if (own && contract && chains.length === 1 && /^[A-Z][A-Z0-9_]*_ROLE$/.test(role) && !denied.has(role)) roles.push({ contract, fact: `role-${role}-${holder as `0x${string}`}` });
  }
  return { roles, unclear: (evidence.match(/\bhasRole\(/gi)?.length ?? 0) - roles.length };
}

const AUTHORITY = String.raw`(?:mint|freeze)[ -]?authority\b`;
const VALUE = String.raw`(\b[1-9A-HJ-NP-Za-km-z]{32,44}\b|\b(?:null|none|revoked)\b)`;
/** Each pattern ties a value to the authorities named right beside it. A vault's parent multisig is not the vault, so "of" ends a match. */
const AUTHORITY_STATEMENTS = [
  // "mintAuthority and freezeAuthority were both X", "mint authority is SPL multisig X". Commas join only what "all" or "remain" covers.
  { pattern: String.raw`\b(mint(?: and |/)freeze[ -]authority|${AUTHORITY}(?:(?: and |/|=)${AUTHORITY})*)(?: PDA)?(?:\s*[=:]| (?:is|was|were|as|remain(?:s|ed)?))?(?: both)?\s*(?:(?:(?!vault|of|not)[\w.-]+ ){0,4}(?:multisig|PDA|address|account) )?${VALUE}`, kinds: 1, value: 2 },
  { pattern: String.raw`\b(${AUTHORITY}(?:(?!\b[1-9A-HJ-NP-Za-km-z]{32}).){0,200}?) (?:all [\w -]{0,40}|remain )${VALUE}`, kinds: 1, value: 2 },
  { pattern: String.raw`${VALUE} (?:as|is|was) (?:both )?(?:the )?(mint(?:, | and |/)freeze\b(?=[\w ,/-]{0,120}\bauthority)|${AUTHORITY}(?:(?:, and |, | and |/)${AUTHORITY})*)`, kinds: 2, value: 1 },
  { pattern: String.raw`\b(no|null) (${AUTHORITY})(?=$|[,)]| and\b)`, kinds: 2, value: 1 },
].map(({ pattern, ...groups }) => ({ ...groups, pattern: new RegExp(pattern, "gi") }));

/** Values that one review states for one authority. Null is a stated absence. A past value is not the recorded one. */
function statedAuthorities(sentences: readonly string[], own: string, kind: "mint" | "freeze"): (string | null)[] {
  return sentences.filter((text) => !/\b(?:earlier|prior|previous(?:ly)?|former(?:ly)?|legacy|until|no longer)\b/i.test(text)).flatMap((sentence) => {
    const text = sentence.replace(/\bthis [\w .-]{0,40}?\b(?:address|wallet|account|multisig|PDA)\b/gi, own);
    return AUTHORITY_STATEMENTS.flatMap(({ pattern, kinds, value }) => [...text.matchAll(pattern)]
      .filter((match) => new RegExp(`\\b${kind}(?:[ -]?authority\\b|, | and |/)|\\b${kind}$`, "i").test(match[kinds]!))
      .map((match) => SOLANA_ADDRESS.test(match[value]!) ? match[value]! : null));
  });
}

/** True when the recorded authority holds, a text when it differs, empty when the record does not settle it. */
type AuthorityJudge = (authority: string | null | undefined) => boolean | string;

export function solanaAuthorities(coin: ControlledCoin): { claims: { mint: string; fact: SolanaFact; judge: AuthorityJudge }[]; unrecorded: number; unclear: number } {
  const refsOf = (control: RecordedControl) => (control.deploymentRefs ?? control.routeRefs ?? []).flatMap((ref) => ref.startsWith("solana:") ? [ref.slice(7)] : []);
  const mints = [...new Set((coin.contracts ?? []).flatMap(({ chain, address }) => chain === "solana" && SOLANA_ADDRESS.test(address) ? [address] : []))];
  // Solana addresses are case-sensitive, so the text keeps its spelling.
  const record = JSON.stringify(coin);
  const shortened = [...record.matchAll(/([1-9A-HJ-NP-Za-km-z]{4,})(?:\.{2,}|…)([1-9A-HJ-NP-Za-km-z]*)/g)].filter(([, head, tail]) => `${head}${tail}`.length >= 8);
  const mentioned = (address: string) => record.includes(address) || shortened.some(([, head, tail]) => address.startsWith(head!) && address.endsWith(tail!));
  const claims: ReturnType<typeof solanaAuthorities>["claims"] = [];
  let [unrecorded, unclear] = [0, 0];
  for (const mint of mints) {
    const controls = [...coin.mintAuthority?.controls ?? [], ...coin.bridgeRouteRisk?.controls ?? []].flatMap((control) => {
      const address = control.address ?? control.controllerAddress ?? "";
      const [chain, refs] = [control.chain ?? control.controllerChain, refsOf(control)];
      const applies = refs.includes(mint) || (!refs.length && chain === "solana" && mints.length === 1);
      return applies && SOLANA_ADDRESS.test(address) ? [{ address, label: control.label ?? "", evidence: (control.evidence ?? "").split(/[.;](?:\s|$)/) }] : [];
    });
    for (const kind of ["mint", "freeze"] as const) {
      const topic = new RegExp(`\\b${kind}\\b.*authority|\\b${kind}Authority`, "i");
      // A review that only sets an authority apart does not record it. Its value would be a gap, not a change.
      const reviewed = controls.some(({ label, evidence }) => [label, ...evidence].some((text) => topic.test(text) && !/\b(?:separate|outside|not included)\b/i.test(text)));
      if (!reviewed) { unrecorded += 1; continue; }
      const expected = [...new Set(controls.flatMap(({ address, label, evidence }) => {
        const stated = statedAuthorities(evidence.filter((text) => !mints.some((other) => other !== mint && text.includes(other))), address, kind);
        // The control may be the multisig behind the authority, so the value its own evidence states comes before its address.
        return stated.length || !topic.test(label) || /upgrade/i.test(label) ? stated : [address];
      }))];
      if (expected.length !== 1) unclear += 1;
      const recorded = expected.map((value) => value ?? "none").join(", ");
      claims.push({ mint, fact: `${kind}-authority`, judge: (authority) => {
        if (authority === undefined) return "";
        if (expected.includes(authority)) return expected.length === 1 || "";
        if (authority === null) return expected.length ? `${kind} authority is revoked, recorded ${recorded}` : "";
        if (!mentioned(authority)) return `${kind} authority is ${authority}, not named in the record`;
        // A name elsewhere in the record, or one of several stated values, proves neither a match nor a change.
        return expected.length === 1 ? `${kind} authority is ${authority}, recorded ${recorded}` : "";
      } });
    }
  }
  return { claims, unrecorded, unclear };
}

/** Both comparisons require the same initialized mint and clock at one finalized slot. */
export function parseSolanaMint(result: unknown) {
  if (!isRecord(result) || !isRecord(result.context) || !Array.isArray(result.value) || result.value.length !== 2) return;
  const slot = result.context.slot;
  if (typeof slot !== "number" || !Number.isSafeInteger(slot) || slot <= 0) return;
  const [clock, account] = result.value as unknown[];
  const info = (value: unknown, program: string, type: string) => {
    if (!isRecord(value) || value.executable !== false || !isRecord(value.data) || value.data.program !== program) return;
    const { parsed } = value.data;
    if (isRecord(parsed) && parsed.type === type && isRecord(parsed.info)) return parsed.info;
  };
  const time = info(clock, "sysvar", "clock");
  if (!isRecord(clock) || clock.owner !== "Sysvar1111111111111111111111111111111111111" || time?.slot !== slot) return;
  const timestamp = time.unixTimestamp;
  if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp <= 0) return;
  const program = isRecord(account) && typeof account.owner === "string" ? TOKEN_PROGRAMS.get(account.owner) : undefined;
  const mint = program && info(account, program, "mint");
  // No mint is not proof of a revoked authority or a zero supply.
  if (!mint || mint.isInitialized !== true) return { timestamp, mint: null };
  const { mintAuthority, freezeAuthority, supply, decimals } = mint;
  const authority = (value: unknown): value is string | null => value === null || isSolanaPublicKey(value);
  if (!authority(mintAuthority) || !authority(freezeAuthority) ||
    typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 255 ||
    typeof supply !== "string" || !/^(?:0|[1-9]\d{0,19})$/.test(supply) || BigInt(supply) > 0xffff_ffff_ffff_ffffn) return { timestamp, mint: null };
  return { timestamp, mint: { mintAuthority, freezeAuthority, supply, decimals } };
}
