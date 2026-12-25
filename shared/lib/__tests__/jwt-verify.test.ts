import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import {
  normalizeTeamDomain,
  verifyAccessJwt,
  verifyAccessJwtClaims,
  verifyAccessJwtUserIdentity,
  _resetJwksCache,
} from "@shared/lib/cloudflare-access-jwt";


function base64urlEncode(data: string): string {
  const encoded = btoa(data);
  return encoded.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64urlEncodeBytes(data: ArrayBuffer): string {
  const bytes = new Uint8Array(data);
  const encoded = btoa(String.fromCharCode(...bytes));
  return encoded.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function makeJwtParts(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): { headerB64: string; payloadB64: string; token: string } {
  const headerB64 = base64urlEncode(JSON.stringify(header));
  const payloadB64 = base64urlEncode(JSON.stringify(payload));
  // Fake signature — will fail crypto verification but allows claim tests
  const sigB64 = base64urlEncode("fake-signature-bytes");
  return { headerB64, payloadB64, token: `${headerB64}.${payloadB64}.${sigB64}` };
}

let signingPair: CryptoKeyPair;
let publicJwk: JsonWebKey;
beforeAll(async () => {
  signingPair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  ) as CryptoKeyPair;
  publicJwk = await crypto.subtle.exportKey("jwk", signingPair.publicKey) as JsonWebKey;
});

async function makeSignedJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<{ token: string; jwk: Record<string, unknown> }> {
  const keyPair = signingPair;
  const headerB64 = base64urlEncode(JSON.stringify(header));
  const payloadB64 = base64urlEncode(JSON.stringify(payload));
  const signingInput = `${headerB64}.${payloadB64}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    keyPair.privateKey,
    new TextEncoder().encode(signingInput),
  );

  return {
    token: `${signingInput}.${base64urlEncodeBytes(signature)}`,
    jwk: {
      ...publicJwk,
      kid: String(header.kid),
      alg: "RS256",
      use: "sig",
    },
  };
}

const TEAM_DOMAIN = "pharos";
const OTHER_TEAM_DOMAIN = "ops";
const AUD = "test-aud-value";
const ISSUER = `https://${TEAM_DOMAIN}.cloudflareaccess.com`;
const OTHER_ISSUER = `https://${OTHER_TEAM_DOMAIN}.cloudflareaccess.com`;
const JWKS_URL = `https://${TEAM_DOMAIN}.cloudflareaccess.com/cdn-cgi/access/certs`;
const OTHER_JWKS_URL = `https://${OTHER_TEAM_DOMAIN}.cloudflareaccess.com/cdn-cgi/access/certs`;

function validClaims(overrides?: Partial<Record<string, unknown>>): Record<string, unknown> {
  return {
    aud: AUD,
    exp: Math.floor(Date.now() / 1000) + 3600,
    iss: ISSUER,
    iat: Math.floor(Date.now() / 1000) - 60,
    sub: "user-id",
    email: "admin@example.com",
    ...overrides,
  };
}

function validHeader(overrides?: Partial<Record<string, unknown>>): Record<string, unknown> {
  return {
    alg: "RS256",
    kid: "test-kid-1",
    typ: "JWT",
    ...overrides,
  };
}

// A minimal valid JWKS response — the key values are structurally valid
// but won't actually verify the fake signatures in unit tests.
const MOCK_JWKS = {
  keys: [
    {
      kid: "test-kid-1",
      kty: "RSA",
      alg: "RS256",
      use: "sig",
      n: "0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw",
      e: "AQAB",
    },
  ],
};


const expectRejected = async (token: string) => expect(await verifyAccessJwt({ token, aud: AUD, teamDomain: TEAM_DOMAIN })).toBe(false);

describe("verifyAccessJwt", () => {
  beforeEach(() => {
    _resetJwksCache();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    _resetJwksCache();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });


  describe("malformed tokens", () => {
    it.each([
      ["empty string", ""], ["two parts", "abc.def"], ["four parts", "a.b.c.d"], ["invalid base64url header", "!!!.abc.def"],
      ["header missing kid", makeJwtParts({ alg: "RS256" }, validClaims()).token],
      ["header missing alg", makeJwtParts({ kid: "k1" }, validClaims()).token],
    ])("rejects %s", async (_name, token) => {
      const fetchMock = mockFetch([]);
      await expectRejected(token);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });


  describe("claim validation", () => {
    it.each([
      ["expired", { exp: 1 }],
      ["missing expiry", { exp: undefined }],
      ["wrong audience string", { aud: "wrong-aud" }],
      ["wrong audience array", { aud: ["wrong-1", "wrong-2"] }],
      ["missing audience", { aud: undefined }],
      ["wrong issuer", { iss: "https://evil.cloudflareaccess.com" }],
      ["future not-before", { nbf: 4_000_000_000 }],
    ])("rejects a signed token with %s", async (_name, overrides) => {
      const control = await makeSignedJwt(validHeader(), validClaims());
      mockFetch([{ match: () => true, body: { keys: [control.jwk] } }]);
      expect(await verifyAccessJwt({ token: control.token, aud: AUD, teamDomain: TEAM_DOMAIN })).toBe(true);
      const { token } = await makeSignedJwt(validHeader(), validClaims(overrides));
      await expectRejected(token);
    });

    it.each([
      ["normalizes a full URL teamDomain before issuer comparison", () => validClaims(), ISSUER],
      ["accepts token with audience as array containing correct aud", () => validClaims({ aud: ["other-aud", AUD] }), TEAM_DOMAIN],
    ] as const)("%s", async (_title, claims, teamDomain) => {
      const { token, jwk } = await makeSignedJwt(validHeader(), claims());
      mockFetch([{ match: () => true, body: { keys: [jwk] } }]);
      expect(await verifyAccessJwt({ token, aud: AUD, teamDomain })).toBe(true);
    });

    it.each([
      ["rejects a token whose Access type does not match the expected type", () => validClaims({ type: "org" })],
      ["rejects a token with missing Access type when an expected type is configured", () => validClaims()],
    ] as const)("%s", async (_title, claims) => {
      const { token, jwk } = await makeSignedJwt(validHeader(), claims());
      mockFetch([{ match: () => true, body: { keys: [jwk] } }]);

      expect(await verifyAccessJwt({ token, aud: AUD, teamDomain: TEAM_DOMAIN, expectedType: "app" })).toBe(false);
    });

    it("rejects a service-token subject when a user subject is required", async () => {
      const { token, jwk } = await makeSignedJwt(
        validHeader(),
        validClaims({
          type: "app",
          common_name: "service-token.access",
          sub: "",
        }),
      );
      mockFetch([{ match: () => true, body: { keys: [jwk] } }]);

      expect(
        await verifyAccessJwt({
          token,
          aud: AUD,
          teamDomain: TEAM_DOMAIN,
          expectedType: "app",
          expectedSubject: "user",
        }),
      ).toBe(false);
    });


    it("accepts a valid signed user Access JWT when a user subject is required", async () => {
      const { token, jwk } = await makeSignedJwt(validHeader(), validClaims({ type: "app" }));
      mockFetch([{ match: () => true, body: { keys: [jwk] } }]);

      await expect(
        verifyAccessJwt({
          token,
          aud: AUD,
          teamDomain: TEAM_DOMAIN,
          expectedType: "app",
          expectedSubject: "user",
        }),
      ).resolves.toBe(true);
    });

    it("returns normalized identity only after user Access JWT verification", async () => {
      const { token, jwk } = await makeSignedJwt(
        validHeader(),
        validClaims({ type: "app", email: " Operator@Example.COM ", sub: " operator-subject " }),
      );
      mockFetch([{ match: () => true, body: { keys: [jwk] } }]);

      await expect(
        verifyAccessJwtUserIdentity({
          token,
          aud: AUD,
          teamDomain: TEAM_DOMAIN,
          expectedType: "app",
        }),
      ).resolves.toEqual({ email: "operator@example.com", subject: "operator-subject" });
    });

    it("returns normalized identity claims for user and service tokens, and null when unverified", async () => {
      const claims = async (overrides: Record<string, unknown>) => {
        const { token, jwk } = await makeSignedJwt(validHeader(), validClaims({ sub: "operator-1", ...overrides }));
        mockFetch([{ match: () => true, body: { keys: [jwk] } }]);
        return verifyAccessJwtClaims({ token, aud: AUD, teamDomain: TEAM_DOMAIN });
      };

      await expect(claims({ email: " Operator@Example.com " }))
        .resolves.toEqual({ email: "operator@example.com", sub: "operator-1", commonName: null });
      await expect(claims({ email: undefined, sub: "", common_name: "client.access" }))
        .resolves.toEqual({ email: null, sub: null, commonName: "client.access" });
      await expect(claims({ aud: "other-audience" })).resolves.toBeNull();
    });

    it("normalizes Access team URLs without accepting spoofed hosts", () => {
      expect(normalizeTeamDomain(" pharos-test ")).toBe("pharos-test");
      expect(normalizeTeamDomain("https://pharos-test.cloudflareaccess.com/")).toBe("pharos-test");
      for (const u of ["https://pharos-test.cloudflareaccess.com.evil.com", "https://a.b.cloudflareaccess.com", "https://[invalid"]) expect(normalizeTeamDomain(u)).toBe(u);
    });
  });


  describe("JWKS fetch", () => {
    it("returns false when JWKS fetch fails", async () => {
      mockFetch([{ match: () => true, outcomes: [new Error("network error")] }]);
      const { token } = makeJwtParts(validHeader(), validClaims());
      await expectRejected(token);
    });

    it.each([
      ["non-200", 404, (keys: string) => keys, true], ["oversized", 200, (keys: string) => keys + " ".repeat(65_536), true],
      ["schema-invalid", 200, () => '{"keys":[{"kid":"test-kid-1"}]}', false], ["keyless", 200, () => "{}", false],
    ] as const)("rejects a %s key set and releases an unread body", async (_name, status, body, cancelled) => {
      const { token, jwk } = await makeSignedJwt(validHeader(), validClaims());
      const cancel = vi.fn();
      const stream = new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(body(JSON.stringify({ keys: [jwk] })))); if (!cancelled) c.close(); }, cancel,
      });
      vi.stubGlobal("fetch", async () => new Response(stream, { status }));
      await expectRejected(token);
      expect(cancel).toHaveBeenCalledTimes(cancelled ? 1 : 0);
    });

    it("returns false when JWKS has no matching kid", async () => {
      const { token, jwk } = await makeSignedJwt(validHeader(), validClaims());
      mockFetch([{ match: () => true, body: { keys: [{ ...jwk, kid: "other-kid" }] } }]);
      await expectRejected(token);
    });

    it("reads the key set again for an unlisted kid at most once per cooldown", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const old = await makeSignedJwt(validHeader({ kid: "old-kid" }), validClaims());
      const rotated = await makeSignedJwt(validHeader({ kid: "rotated-kid" }), validClaims());
      const ecKey = { kid: "ec", kty: "EC", alg: "ES256" };
      const fetchMock = mockFetch([{ match: () => true, outcomes: [
        { body: { keys: [old.jwk] } }, new Error("network error"), { body: { keys: [ecKey, rotated.jwk] } },
      ] }]);
      const step = async (token: string, advanceMs: number, accepted: boolean, fetches: number) => {
        vi.setSystemTime(Date.now() + advanceMs);
        expect(await verifyAccessJwt({ token, aud: AUD, teamDomain: TEAM_DOMAIN })).toBe(accepted);
        expect(fetchMock).toHaveBeenCalledTimes(fetches);
      };
      await step(old.token, 0, true, 1);
      await step(rotated.token, 29_999, false, 1);
      await step(rotated.token, 1, false, 2);
      await step(rotated.token, 29_999, false, 2);
      await step(old.token, 0, true, 2);
      await step(rotated.token, 1, true, 3);
    });
  });


  describe("JWKS caching", () => {

    it("re-fetches JWKS after cache expiry", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = 1_800_000_000_000;
      vi.setSystemTime(start);
      const { token, jwk } = await makeSignedJwt(validHeader(), validClaims({ exp: start / 1000 + 7200 }));
      const fetchMock = mockFetch([{ match: () => true, body: { keys: [jwk] } }]);
      expect(await verifyAccessJwt({ token, aud: AUD, teamDomain: TEAM_DOMAIN })).toBe(true);
      vi.setSystemTime(start + 3_600_000 - 1);
      expect(await verifyAccessJwt({ token, aud: AUD, teamDomain: TEAM_DOMAIN })).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      vi.setSystemTime(start + 3_600_000);
      expect(await verifyAccessJwt({ token, aud: AUD, teamDomain: TEAM_DOMAIN })).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("keeps JWKS caches isolated per team domain", async () => {
      const fetchMock = mockFetch([{ match: () => true, body: MOCK_JWKS }]);

      const { token: token1 } = makeJwtParts(validHeader(), validClaims());
      await verifyAccessJwt({ token: token1, aud: AUD, teamDomain: TEAM_DOMAIN });

      const { token: token2 } = makeJwtParts(validHeader(), validClaims({ iss: OTHER_ISSUER }));
      await verifyAccessJwt({ token: token2, aud: AUD, teamDomain: OTHER_TEAM_DOMAIN });

      const { token: token3 } = makeJwtParts(validHeader(), validClaims());
      await verifyAccessJwt({ token: token3, aud: AUD, teamDomain: TEAM_DOMAIN });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        JWKS_URL,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        OTHER_JWKS_URL,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
  });


  describe("algorithm handling", () => {
    it("rejects unsupported algorithm", async () => {
      mockFetch([{ match: () => true, body: {
        keys: [{ ...MOCK_JWKS.keys[0], kid: "test-kid-1", alg: "ES256" }],
      } }]);
      const { token } = makeJwtParts(validHeader({ alg: "ES256" }), validClaims());
      await expectRejected(token);
    });

    it("rejects a token whose header.alg disagrees with the JWKS key alg", async () => {
      // Sign the mismatched header itself with RS256: cryptography alone must accept it.
      const { token: confusedToken, jwk } = await makeSignedJwt(validHeader({ alg: "RS512" }), validClaims());
      mockFetch([{ match: () => true, body: { keys: [jwk] } }]);

      expect(await verifyAccessJwt({ token: confusedToken, aud: AUD, teamDomain: TEAM_DOMAIN })).toBe(false);
    });
  });
});
