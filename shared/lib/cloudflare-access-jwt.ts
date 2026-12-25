/**
 * Cloudflare Access JWT verification using Web Crypto API.
 *
 * This module is runtime-neutral: it depends only on Web Platform APIs
 * available in both Worker and Pages runtimes.
 */

import { z } from "zod";
import { base64UrlToBytes } from "./base64url";
import { bufferReadableStream } from "./bounded-stream";

export interface JwtVerifyOptions {
  token: string;
  aud: string;
  teamDomain: string;
  expectedType?: "app" | "org";
  expectedSubject?: "user";
}

export interface VerifiedAccessUserIdentity {
  email: string;
  subject: string;
}

/** Identity claims of a verified token; a service token carries only `commonName` (its client ID). */
export interface VerifiedAccessJwtClaims {
  email: string | null;
  sub: string | null;
  commonName: string | null;
}

const JwksKeySchema = z.object({
  kid: z.string().min(1),
  kty: z.string(),
  alg: z.string(),
  n: z.string(),
  e: z.string(),
  use: z.string().optional(),
});
const JwksResponseSchema = z.object({ keys: z.array(z.unknown()) });

type JwksKey = z.output<typeof JwksKeySchema>;

interface JwtHeader {
  kid: string;
  alg: string;
  typ?: string;
}

interface JwtPayload {
  aud?: string | string[];
  exp?: number;
  iss?: string;
  iat?: number;
  nbf?: number;
  sub?: string;
  email?: string;
  common_name?: string;
  type?: string;
}

interface CachedJwksEntry {
  keys: JwksKey[];
  expiresAt: number;
  /** Earliest time a token naming an unlisted key may trigger another read. */
  refetchAfter: number;
}

const jwksCache = new Map<string, CachedJwksEntry>();
const JWKS_CACHE_TTL_MS = 60 * 60 * 1000;
const JWKS_REFETCH_COOLDOWN_MS = 30_000;
const JWKS_FETCH_TIMEOUT_MS = 5_000;
const JWKS_MAX_RESPONSE_BYTES = 64 * 1024;

export function _resetJwksCache(): void {
  jwksCache.clear();
}

function decodeJsonPart<T>(part: string): T | null {
  try {
    const decoded = base64UrlToBytes(part);
    const text = new TextDecoder().decode(decoded);
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

async function fetchJwks(teamDomain: string, options: { forceRefresh?: boolean } = {}): Promise<JwksKey[] | null> {
  const now = Date.now();
  const cached = jwksCache.get(teamDomain);
  if (!options.forceRefresh && cached && now < cached.expiresAt) {
    return cached.keys;
  }

  try {
    const url = `https://${teamDomain}.cloudflareaccess.com/cdn-cgi/access/certs`;
    const signal = AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS);
    const response = await fetch(url, { signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return null;
    }
    const { bytes } = await bufferReadableStream(response.body, { maxBytes: JWKS_MAX_RESPONSE_BYTES, signal });
    const parsed = JwksResponseSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
    // An unsupported key type must not hide the usable keys published beside it.
    const keys = (parsed.data?.keys ?? []).flatMap((key) => JwksKeySchema.safeParse(key).data ?? []);
    if (keys.length === 0) return null;

    jwksCache.set(teamDomain, {
      keys,
      expiresAt: now + JWKS_CACHE_TTL_MS,
      refetchAfter: now + JWKS_REFETCH_COOLDOWN_MS,
    });
    return keys;
  } catch {
    return null;
  }
}

/** Read the key set again for an unlisted key ID, at most once per cooldown. */
async function refetchJwks(teamDomain: string): Promise<JwksKey[] | null> {
  const now = Date.now();
  const cached = jwksCache.get(teamDomain);
  if (cached) {
    if (now < cached.refetchAfter) return null;
    cached.refetchAfter = now + JWKS_REFETCH_COOLDOWN_MS;
  }
  return fetchJwks(teamDomain, { forceRefresh: true });
}

function importAlgorithm(alg: string): { name: string; hash: string } | null {
  switch (alg) {
    case "RS256":
      return { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    case "RS384":
      return { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" };
    case "RS512":
      return { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" };
    default:
      return null;
  }
}

async function importPublicKey(jwk: JwksKey): Promise<CryptoKey | null> {
  const algorithm = importAlgorithm(jwk.alg);
  if (!algorithm) return null;

  try {
    return await crypto.subtle.importKey(
      "jwk",
      {
        kty: jwk.kty,
        n: jwk.n,
        e: jwk.e,
        alg: jwk.alg,
        use: jwk.use ?? "sig",
      },
      algorithm,
      false,
      ["verify"],
    );
  } catch {
    return null;
  }
}

/**
 * Extracts the bare team name from a CF Access team domain value.
 *
 * Accepts either the bare name ("pharos-watch") or a full URL
 * ("https://pharos-watch.cloudflareaccess.com") and normalizes to just
 * the team name. This guards against misconfiguration where someone
 * pastes the full issuer URL into CF_ACCESS_TEAM_DOMAIN.
 */
export function normalizeTeamDomain(input: string): string {
  const trimmed = input.trim();
  if (!/^https?:\/\//i.test(trimmed)) return trimmed;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    const suffix = ".cloudflareaccess.com";
    if (host.endsWith(suffix)) {
      const team = host.slice(0, -suffix.length);
      if (team.length > 0 && !team.includes(".")) return team;
    }
  } catch {
    // Fall through to trimmed input so callers still fail closed on invalid URLs.
  }
  return trimmed;
}

export async function verifyAccessJwt(options: JwtVerifyOptions): Promise<boolean> {
  const { token, aud } = options;
  const teamDomain = normalizeTeamDomain(options.teamDomain);

  const parts = token.split(".");
  if (parts.length !== 3) return false;

  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeJsonPart<JwtHeader>(headerB64);
  if (!header?.kid || !header.alg) return false;

  const payload = decodeJsonPart<JwtPayload>(payloadB64);
  if (!payload) return false;

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= now) return false;
  if (typeof payload.nbf === "number" && payload.nbf > now) return false;

  const audValues = Array.isArray(payload.aud) ? payload.aud : typeof payload.aud === "string" ? [payload.aud] : [];
  if (!audValues.includes(aud)) return false;

  const expectedIssuer = `https://${teamDomain}.cloudflareaccess.com`;
  if (payload.iss !== expectedIssuer) return false;
  if (options.expectedType && payload.type !== options.expectedType) return false;
  if (
    options.expectedSubject === "user" &&
    (typeof payload.email !== "string" ||
      payload.email.trim().length === 0 ||
      typeof payload.sub !== "string" ||
      payload.sub.trim().length === 0)
  ) {
    return false;
  }

  const keys = await fetchJwks(teamDomain);
  if (!keys) return false;

  const matchingKey = keys.find((k) => k.kid === header.kid)
    ?? (await refetchJwks(teamDomain))?.find((k) => k.kid === header.kid);
  if (!matchingKey) return false;

  // Pin the verification algorithm to the JWKS key, never to the attacker-
  // controlled token header. Reject any token whose header.alg disagrees with
  // the key's published alg (JWT "algorithm confusion" defense).
  if (header.alg !== matchingKey.alg) return false;

  const cryptoKey = await importPublicKey(matchingKey);
  if (!cryptoKey) return false;

  const algorithm = importAlgorithm(matchingKey.alg);
  if (!algorithm) return false;

  try {
    const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const signature = base64UrlToBytes(signatureB64);
    return await crypto.subtle.verify(
      algorithm.name,
      cryptoKey,
      signature as BufferSource,
      signingInput as BufferSource,
    );
  } catch {
    return false;
  }
}

export function normalizeVerifiedEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || /[\s\u0000-\u001f\u007f]/u.test(email)) return null;
  const separator = email.indexOf("@");
  return separator > 0 && separator < email.length - 1 ? email : null;
}

function normalizeVerifiedSubject(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const subject = value.trim();
  if (subject.length === 0 || subject.length > 512 || /[\u0000-\u001f\u007f]/u.test(subject)) return null;
  return subject;
}

export async function verifyAccessJwtClaims(options: JwtVerifyOptions): Promise<VerifiedAccessJwtClaims | null> {
  if (!(await verifyAccessJwt(options))) return null;
  const payload = decodeJsonPart<JwtPayload>(options.token.split(".")[1]);
  return {
    email: normalizeVerifiedEmail(payload?.email),
    sub: normalizeVerifiedSubject(payload?.sub),
    commonName: normalizeVerifiedSubject(payload?.common_name),
  };
}

export async function verifyAccessJwtUserIdentity(
  options: Omit<JwtVerifyOptions, "expectedSubject">,
): Promise<VerifiedAccessUserIdentity | null> {
  const verified = await verifyAccessJwt({ ...options, expectedSubject: "user" });
  if (!verified) return null;

  const parts = options.token.split(".");
  if (parts.length !== 3) return null;
  const payload = decodeJsonPart<JwtPayload>(parts[1]);
  const email = normalizeVerifiedEmail(payload?.email);
  const subject = normalizeVerifiedSubject(payload?.sub);
  return email && subject ? { email, subject } : null;
}
