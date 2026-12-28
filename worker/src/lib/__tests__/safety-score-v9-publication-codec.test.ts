import { bytesToBase64 } from "@shared/lib/base64";
import { stableJsonStringifyV1 as stableJson } from "@shared/lib/stable-json";
import {
  SAFETY_SCORE_V9_PUBLICATION_MAX_READ_COMPRESSED_BYTES as MAX_READ_COMPRESSED_BYTES,
  SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_COMPRESSED_BYTES as MAX_WRITE_COMPRESSED_BYTES,
  SAFETY_SCORE_V9_PUBLICATION_MAX_READ_UNCOMPRESSED_BYTES as MAX_READ_UNCOMPRESSED_BYTES,
  SAFETY_SCORE_V9_PUBLICATION_MAX_WRITE_UNCOMPRESSED_BYTES as MAX_WRITE_UNCOMPRESSED_BYTES,
  SAFETY_SCORE_V9_PUBLICATION_MAX_READ_STORED_BYTES as MAX_READ_STORED_BYTES,
} from "@shared/lib/safety-score-v9-publication-limits";
import type { SafetyScoreV9CurrentResponse } from "@shared/types/safety-score-v9-public";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { deepFreeze } from "@shared/types/safety-score-v9-immutable";
import {
  makeWorkerSafetyScoreV9Publication as makePublication,
} from "../../test-helpers/report-cards-v9";
import {
  admitAndSerializeSafetyScoreV9Publication,
  parseSafetyScoreV9Publication as parsePublication,
  publicationIdentityFromStorageEnvelope,
  SafetyScoreV9StorageMetadataSchema,
  serializeSafetyScoreV9Publication as serializePublication,
} from "../safety-score-v9/publication-codec";
import { buildSafetyScoreV9PublicationIdentity } from "../report-cards-v9-projection";
import { resolveWorkerCommitSha } from "../safety-score-v9/capture-control";
import { parseSafetyScoreV9PublicationProvenance } from "../safety-score-v9/publication-provenance";
import {
  decodePublicationDictionary, encodePublicationDictionary,
  PUBLICATION_DICTIONARY_MAX_ENTRIES, PUBLICATION_DICTIONARY_MAX_ENTRY_BYTES, PUBLICATION_DICTIONARY_MAX_READ_PACKED_BYTES,
  PUBLICATION_DICTIONARY_MAX_TABLE_BYTES,
} from "../safety-score-v9/publication-dictionary";
import { shardSafetyScoreV9PublicationStoredValue, reassembleSafetyScoreV9PublicationStoredValue,
  SAFETY_SCORE_V9_PUBLICATION_CHUNK_MAX_BYTES } from "../safety-score-v9/publication-chunks";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const admitsMetadata = (metadata: unknown) => SafetyScoreV9StorageMetadataSchema.safeParse(metadata).success;
const storedEnvelope = async (publication = makePublication()) => JSON.parse(await serializePublication(publication));

/** Overrides fields of a stored envelope and requires the reader to refuse the result. */
async function expectRejected(envelope: Record<string, unknown>, changes: Record<string, unknown>, error: RegExp | string) {
  await expect(parsePublication(stableJson({ ...envelope, ...changes }))).rejects.toThrow(error);
}

async function authenticatedPayload(
  publication: SafetyScoreV9CurrentResponse,
  mutate: (payload: SafetyScoreV9CurrentResponse) => unknown,
) {
  const envelope = await storedEnvelope(publication);
  return authenticatedBytes(envelope, Buffer.from(stableJson(mutate(structuredClone(publication)))));
}

/** Re-signs a mutated canonical payload inside an authenticated dictionary envelope (empty entry table). */
function authenticatedBytes(envelope: Record<string, unknown>, payload: Buffer) {
  const packed = Buffer.concat([Buffer.from("[]\n"), payload]);
  const compressed = gzipSync(packed);
  return stableJson({
    ...envelope, payloadSha256: sha256(payload),
    uncompressedBytes: payload.byteLength, packedBytes: packed.byteLength,
    compressedBytes: compressed.byteLength,
    payload: bytesToBase64(new Uint8Array(compressed)),
  });
}

function compressionBudgetPublication(entropyBytes: number): SafetyScoreV9CurrentResponse {
  const publication = makePublication();
  // Deterministic high-entropy content exercises real gzip and admission.
  const entropy = Buffer.alloc(entropyBytes);
  let state = 0x12345678;
  for (let index = 0; index < entropy.length; index++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    entropy[index] = state >>> 24;
  }
  publication.sourceGenerations.compressedBudgetFixture = entropy.toString("base64");
  return publication;
}

describe("Safety Score V9 publication codec", () => {
  it("reads optional local authority exposure through compressed storage and refuses bare schema-8 JSON", async () => {
    const publication = makePublication();
    const exposure = { worstQuality: 60, coveredShare: 0.99,
      slices: [{ deploymentLabel: "Ethereum vault", share: 0.99, quality: 60 }], moreCount: 0 };
    publication.cards[0]!.localAuthorityExposure = exposure;
    const stored = await serializePublication(publication);
    expect((await parsePublication(stored)).cards[0]!.localAuthorityExposure).toEqual(exposure);
    await expect(parsePublication(stableJson(publication))).rejects.toThrow(/storageSchemaVersion/);
  });
  it("emits dictionary storage and refuses the retired storage-v1 envelope", async () => {
    const first = makePublication().cards[0]!;
    first.sharedBookId = "Repeated long evidence identité \\u0000 \"quoted\" \u{10400}".repeat(4);
    const second = structuredClone(first);
    second.id = "usdt-tether";
    const publication = makePublication({ cards: [first, second] });
    publication.sourceGenerations.marker = "\u00000";
    const canonical = Buffer.from(stableJson(publication));
    const dictionary = await serializePublication(publication);
    expect(await serializePublication(publication)).toBe(dictionary);
    const packed = JSON.parse(dictionary);
    expect(packed).toMatchObject({
      kind: "safety-score-v9-publication",
      storageSchemaVersion: 2, encoding: "gzip-json-dictionary-base64-v1",
      payloadSha256: sha256(canonical), uncompressedBytes: canonical.byteLength,
    });
    expect(packed.packedBytes).toBeLessThan(canonical.byteLength);
    const { payload: _payload, ...metadata } = packed;
    expect(admitsMetadata(metadata)).toBe(true);
    expect(admitsMetadata({ ...metadata, storageSchemaVersion: 1 })).toBe(false);
    expect(admitsMetadata({ ...metadata, packedBytes: undefined })).toBe(false);
    expect(admitsMetadata({ ...metadata, packedBytes: PUBLICATION_DICTIONARY_MAX_READ_PACKED_BYTES + 1 })).toBe(false);
    const decoded = await parsePublication(dictionary);
    expect(Buffer.from(stableJson(decoded))).toEqual(canonical);
    expect(decoded.cards[0]).not.toBe(decoded.cards[1]);
    await expectRejected(packed, { payloadSha256: "f".repeat(64) }, /checksum mismatch/);
    await expectRejected(packed, { packedBytes: packed.packedBytes - 1 }, /declared uncompressed byte length/);
    // "QR==" and "QQ==" decode to the same byte; only the second is the canonical spelling.
    await expectRejected(packed, { payload: "QR==" }, /base64 payload is not canonical/);
    await expectRejected(packed, { payload: "!" }, /Malformed Safety Score v9 publication base64 payload/);
    const noncanonical = Buffer.from(JSON.stringify(publication));
    const transport = gzipSync(Buffer.concat([Buffer.from("[]\n"), noncanonical]));
    await expectRejected(packed, {
      payload: bytesToBase64(transport), compressedBytes: transport.length,
      packedBytes: noncanonical.length + 3, uncompressedBytes: noncanonical.length,
      payloadSha256: sha256(noncanonical),
    }, /not canonical/);
    // The pre-dictionary gzip envelope (storage schema 1) is refused, never coerced to the current shape.
    const { packedBytes: _packedBytes, ...legacyEnvelope } = packed;
    const legacyCompressed = gzipSync(canonical);
    const legacyStored = stableJson({
      ...legacyEnvelope, storageSchemaVersion: 1, encoding: "gzip-base64", compressedBytes: legacyCompressed.byteLength,
      payload: bytesToBase64(new Uint8Array(legacyCompressed)),
    });
    expect(admitsMetadata(JSON.parse(legacyStored))).toBe(false);
    await expect(parsePublication(legacyStored)).rejects.toThrow(/storageSchemaVersion/);
  });

  it("restores a synthetic card set exactly, including escaped markers, keys and token boundaries", () => {
    const repeated = "Long shared évidence \u{10400} \"quoted\" \u0000 \\".repeat(200);
    const value = {
      cards: Array.from({ length: 16 }, (_, index) => ({ id: index, a: repeated, b: repeated })),
      ["\u00000"]: ["\u00000", "\u0000\u00001", ["@s", 0], "\u0000x"],
      huge: "x".repeat(70_000), escaped: ["\u0000".repeat(8), "\u0000".repeat(8)],
    };
    const encoded = encodePublicationDictionary(value);
    const canonical = Buffer.from(stableJson(value));
    const packed = [...encoded.chunks].join("");
    expect(canonical.byteLength).toBeGreaterThan(64 * 1_024);
    const decoded = Buffer.from(decodePublicationDictionary(Buffer.from(packed), canonical.byteLength));
    expect(Buffer.compare(decoded, canonical)).toBe(0);
    expect(encoded.contentSha256).toBe(sha256(canonical));
    expect(Buffer.byteLength(packed)).toBeLessThan(canonical.byteLength / 2);
  });

  it("rejects nested non-string table entries before canonical traversal", () => {
    const nested = `${"[".repeat(5_000)}0${"]".repeat(5_000)}`;
    expect(() => decodePublicationDictionary(Buffer.from(`[${nested}]\n{}`), 2))
      .toThrow("Invalid publication dictionary entry");
  });

  it.each([
    ["not-a-table", 2],
    ["{}\n{}", 2],
    ['[1]\n{}', 2],
    [`${JSON.stringify(["x".repeat(32), "x".repeat(32)])}\n{}`, 2],
    [`${JSON.stringify(["x".repeat(PUBLICATION_DICTIONARY_MAX_ENTRY_BYTES)])}\n{}`, 2],
    [`${JSON.stringify(Array(PUBLICATION_DICTIONARY_MAX_ENTRIES + 1).fill("x".repeat(32)))}\n{}`, 2],
    [`${" ".repeat(PUBLICATION_DICTIONARY_MAX_TABLE_BYTES + 1)}\n{}`, 2],
    ['[]\n\u00000\u0000', 3],
    ['[]\n\u0000-1\u0000', 3],
    ['[]\n\u000001\u0000', 3],
    ['[]\n\u00000', 3],
    ['[]\n\u0000\u0000', 3],
    ['[ ]\n{}', 2],
    [`${JSON.stringify(["x".repeat(32)])}\n[\u00000\u0000,\u00000\u0000]`, 4],
    ['[]\n{}', 1],
    ['[]\n{}', 3],
    ['[]\n"unterminated', 20],
    ['[]\n{}', MAX_READ_UNCOMPRESSED_BYTES + 1],
  ])("rejects hostile dictionary %s", (packed, length) => {
    expect(() => decodePublicationDictionary(Buffer.from(String(packed)), Number(length))).toThrow();
  });
  it("encodes the same canonical envelope while reusing only frozen schema-equal cards", async () => {
    const publication = deepFreeze(makePublication());
    const { publication: admitted, stored } = await admitAndSerializeSafetyScoreV9Publication(publication);
    expect(admitted.cards[0]).toBe(publication.cards[0]);
    expect(Object.isFrozen(admitted)).toBe(true);
    expect(Object.isFrozen(admitted.cards)).toBe(true);
    const envelope = JSON.parse(stored);
    const raw = Buffer.from(stableJson(publication));
    expect(envelope.payloadSha256).toBe(sha256(raw));
    const packed = Buffer.from([...encodePublicationDictionary(publication).chunks].join(""));
    expect(envelope.payload).toBe(bytesToBase64(gzipSync(packed)));
  });

  it("snapshots mutable callers before compression and leaves their graph unfrozen", async () => {
    const publication = makePublication();
    const original = structuredClone(publication);
    const pending = admitAndSerializeSafetyScoreV9Publication(publication);
    publication.cards[0]!.sharedBookId = "mutated-during-compression";
    publication.sourceGenerations.registry = "mutated-registry";
    const { publication: admitted, stored } = await pending;
    expect(admitted).toEqual(original);
    expect(Object.isFrozen(admitted.cards[0]!.scoreTrace)).toBe(true);
    expect(Object.isFrozen(publication)).toBe(false);
    expect(Object.isFrozen(publication.cards[0])).toBe(false);
    await expect(parsePublication(stored)).resolves.toEqual(original);
  });

  it("validates each producer card without mutating the caller-owned cohort", async () => {
    const publication = makePublication();
    const original = structuredClone(publication);
    const cards = publication.cards;
    const card = cards[0];
    await serializePublication(publication);
    expect(publication).toEqual(original);
    expect(publication.cards).toBe(cards);
    expect(publication.cards[0]).toBe(card);
    publication.cards[0]!.scoreTrace.evidenceResponsibility.totalFactCount = -1;
    await expect(serializePublication(publication)).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: ["cards", 0, "scoreTrace", "evidenceResponsibility", "totalFactCount"] })]),
    });
  });

  it("preserves independent mutable cards when decoding repeated strings", async () => {
    const first = makePublication().cards[0]!;
    first.sharedBookId = "Repeated évidence \u{10400} \u0000 \"text\"";
    const second = structuredClone(first);
    second.id = "usdt-tether";
    const publication = makePublication({ cards: [first, second] });
    const canonical = stableJson(publication);
    const stored = await serializePublication(publication);
    const decoded = await parsePublication(stored);
    expect(stableJson(decoded)).toBe(canonical);
    expect(decoded.cards[0]!.sharedBookId).toBe(decoded.cards[1]!.sharedBookId);
    expect(decoded.cards[0]!.scoreTrace.evidenceResponsibility).not.toBe(decoded.cards[1]!.scoreTrace.evidenceResponsibility);
    decoded.cards[0]!.sharedBookId = "changed";
    decoded.cards[0]!.scoreTrace.evidenceResponsibility.totalFactCount += 1;
    expect(decoded.cards[1]).toEqual(second);
    expect(publication.cards).toEqual([first, second]);
  });

  it("rejects digest and valid identity tampering independently", async () => {
    const publication = makePublication();
    const stored = await serializePublication(publication);
    await expect(parsePublication(stored)).resolves.toEqual(publication);
    const envelope = JSON.parse(stored);
    await expectRejected(envelope, { payloadSha256: "f".repeat(64) }, /checksum mismatch/);
    await expectRejected(envelope, { identity: { ...envelope.identity, publicationGenerationId: "another-publication" } }, /identity mismatch/);
  });

  it("rejects independent compressed and inflated length corruption", async () => {
    const envelope = await storedEnvelope();
    for (const [changes, error] of [
      [{ compressedBytes: envelope.compressedBytes + 1 }, /compressed byte length mismatch/],
      [{ uncompressedBytes: envelope.uncompressedBytes + 1 }, /raw byte length mismatch/],
      [{ uncompressedBytes: envelope.uncompressedBytes - 1 }, /exceeds declared raw byte length/],
      [{ packedBytes: envelope.packedBytes + 1 }, /payload length mismatch/],
    ] as const) {
      await expectRejected(envelope, changes, error);
    }
  });

  it("enforces declared size limits at the exact boundary and one byte beyond", async () => {
    const envelope = await storedEnvelope();
    for (const [field, limit, mismatch, exceeded] of [
      ["compressedBytes", MAX_READ_COMPRESSED_BYTES, /compressed byte length mismatch/, `exceeds ${MAX_READ_COMPRESSED_BYTES} compressed bytes`],
      ["uncompressedBytes", MAX_READ_UNCOMPRESSED_BYTES, /raw byte length mismatch/, `exceeds ${MAX_READ_UNCOMPRESSED_BYTES} uncompressed bytes`],
    ] as const) {
      await expectRejected(envelope, { [field]: limit }, mismatch);
      await expectRejected(envelope, { [field]: limit + 1 }, exceeded);
    }
    await expect(parsePublication(" ".repeat(MAX_READ_STORED_BYTES))).rejects.toThrow(/Malformed.*JSON/);
    await expect(parsePublication(" ".repeat(MAX_READ_STORED_BYTES + 1))).rejects.toThrow(`exceeds ${MAX_READ_STORED_BYTES} stored bytes`);
  });

  it("fits a maximum read payload within stored admission and bounded chunk rows", async () => {
    const envelope = await storedEnvelope();
    // Base64 expansion depends only on byte length, not gzip contents. Keep the
    // real codec's identity/fields and maximize both declared size digit counts.
    const payload = bytesToBase64(new Uint8Array(MAX_READ_COMPRESSED_BYTES));
    const maximumEnvelope = {
      ...envelope,
      compressedBytes: MAX_READ_COMPRESSED_BYTES,
      uncompressedBytes: MAX_READ_UNCOMPRESSED_BYTES,
      payload,
    };
    const { payload: _payload, ...metadata } = maximumEnvelope;
    expect(admitsMetadata(metadata)).toBe(true);
    expect(admitsMetadata({
      ...metadata, compressedBytes: MAX_READ_COMPRESSED_BYTES + 1,
    })).toBe(false);
    const base64Bytes = Math.ceil(MAX_READ_COMPRESSED_BYTES / 3) * 4;
    expect(Buffer.byteLength(payload, "utf8")).toBe(base64Bytes);
    const storedBytes = Buffer.byteLength(stableJson(maximumEnvelope), "utf8");
    const envelopeOverheadBytes = storedBytes - base64Bytes;
    expect(envelopeOverheadBytes).toBeGreaterThan(0);
    expect(storedBytes).toBeLessThanOrEqual(MAX_READ_STORED_BYTES);
    const stored = stableJson(maximumEnvelope);
    const sharded = shardSafetyScoreV9PublicationStoredValue(stored);
    expect(Buffer.byteLength(sharded.envelope)).toBeLessThanOrEqual(SAFETY_SCORE_V9_PUBLICATION_CHUNK_MAX_BYTES);
    expect(sharded.chunks.every(chunk => Buffer.byteLength(chunk.value) <= SAFETY_SCORE_V9_PUBLICATION_CHUNK_MAX_BYTES)).toBe(true);
    expect(reassembleSafetyScoreV9PublicationStoredValue(sharded.envelope, sharded.chunks)).toBe(stored);
    expect(() => reassembleSafetyScoreV9PublicationStoredValue(stableJson({
      ...JSON.parse(sharded.envelope), payloadChunks: { ...JSON.parse(sharded.envelope).payloadChunks,
        storedBytes: MAX_READ_STORED_BYTES + 1 },
    }), sharded.chunks)).toThrow();
  });

  it("reads real gzip near the independent reader ceiling", async () => {
    const envelope = await storedEnvelope();
    const entropyBytes = Math.floor(MAX_READ_COMPRESSED_BYTES * 0.97);
    const publication = compressionBudgetPublication(entropyBytes);
    const stored = authenticatedBytes(envelope, Buffer.from(stableJson(publication)));
    const { compressedBytes } = JSON.parse(stored);
    expect(compressedBytes).toBeGreaterThanOrEqual(entropyBytes);
    expect(compressedBytes).toBeLessThanOrEqual(MAX_READ_COMPRESSED_BYTES);
    await expect(parsePublication(stored)).resolves.toEqual(publication);
  });

  it("rejects real gzip output above the independent writer ceiling", async () => {
    const publication = compressionBudgetPublication(MAX_WRITE_COMPRESSED_BYTES);
    const raw = Buffer.from(stableJson(publication));
    expect(gzipSync(raw).byteLength).toBeGreaterThan(MAX_WRITE_COMPRESSED_BYTES);
    await expect(admitAndSerializeSafetyScoreV9Publication(publication)).rejects.toThrow(
      `compressed byte limit; maximum is ${MAX_WRITE_COMPRESSED_BYTES}`,
    );
  });

  it("round-trips the raw byte ceiling and rejects one additional byte on write", async () => {
    const publication = makePublication();
    publication.sourceGenerations.byteBudgetFixture = "";
    const initialBytes = Buffer.byteLength(stableJson(publication), "utf8");
    publication.sourceGenerations.byteBudgetFixture = "x".repeat(MAX_WRITE_UNCOMPRESSED_BYTES - initialBytes);
    const stored = await serializePublication(publication);
    expect(JSON.parse(stored).uncompressedBytes).toBe(MAX_WRITE_UNCOMPRESSED_BYTES);
    await expect(parsePublication(stored)).resolves.toEqual(publication);
    publication.sourceGenerations.byteBudgetFixture += "x";
    await expect(serializePublication(publication)).rejects.toThrow(`uncompressed byte limit; maximum is ${MAX_WRITE_UNCOMPRESSED_BYTES}`);
  });

  it.each([0, 1] as const)("checks authenticated bytes at the raw reader ceiling (+%i byte)", async (extraBytes) => {
    const publication = makePublication();
    const envelope = await storedEnvelope(publication);
    publication.sourceGenerations.byteBudgetFixture = "";
    publication.sourceGenerations.byteBudgetFixture = "x".repeat(
      MAX_READ_UNCOMPRESSED_BYTES + extraBytes - Buffer.byteLength(stableJson(publication)));
    const raw = Buffer.from(stableJson(publication));
    expect(raw.byteLength).toBe(MAX_READ_UNCOMPRESSED_BYTES + extraBytes);
    const stored = authenticatedBytes(envelope, raw);
    const { payload: _payload, ...metadata } = JSON.parse(stored);
    expect(admitsMetadata(metadata)).toBe(extraBytes === 0);
    if (extraBytes === 0) await expect(parsePublication(stored)).resolves.toEqual(publication);
    else await expect(parsePublication(stored)).rejects.toThrow(
      `exceeds ${MAX_READ_UNCOMPRESSED_BYTES} uncompressed bytes`,
    );
  });

  it("rejects invalid UTF-8 with authenticated transport metadata", async () => {
    const envelope = await storedEnvelope();
    const stored = authenticatedBytes(envelope, Buffer.from([0xc3, 0x28]));
    await expect(parsePublication(stored)).rejects.toThrow(/not valid UTF-8/);
  });

  it("rejects invalid evidence inside a compressed publication with a valid payload digest", async () => {
    const publication = makePublication();
    const stored = await authenticatedPayload(publication, (payload) => {
      payload.cards[0]!.scoreTrace.evidenceResponsibility.totalFactCount = -1;
      return payload;
    });

    await expect(parsePublication(stored)).rejects.toThrow(/totalFactCount/);
    await expect(parsePublication(stored)).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: ["cards", 0, "scoreTrace", "evidenceResponsibility", "totalFactCount"] })]),
    });
  });

  it("keeps card witness admission and complete envelope reconciliation on incremental decode", async () => {
    const publication = makePublication();
    const invalidWitness = await authenticatedPayload(publication, (payload) => {
      payload.cards[0]!.witnessTexts = ["unused witness"];
      return payload;
    });
    await expect(parsePublication(invalidWitness)).rejects.toMatchObject({
      issues: [{ path: ["cards", 0, "witnessTexts"] }],
    });
    const invalidEnvelope = await authenticatedPayload(publication, (payload) => {
      payload.completeness.expectedCount++;
      return payload;
    });
    await expect(parsePublication(invalidEnvelope)).rejects.toThrow(/count|completeness/i);
  });

  it.each([4, 6, 7, 9])("refuses retired or unknown authenticated publication schema %s without coercing it", async (schemaVersion) => {
    const publication = makePublication();
    // Schema 7 is the retired pre-openEvidence envelope; schema 6 the older cutover-pending shape.
    const { openEvidence: _currentBlock, ...previous } = publication;
    const retired = schemaVersion === 7 ? previous : publication;
    const stored = await authenticatedPayload(publication, () => ({ ...retired, schemaVersion }));
    await expect(parsePublication(stored)).rejects.toThrow(`Unsupported Safety Score publication schema ${schemaVersion}`);
    await expect(serializePublication({ ...retired, schemaVersion } as unknown as SafetyScoreV9CurrentResponse))
      .rejects.toThrow(`Unsupported Safety Score publication schema ${schemaVersion}`);
  });


  it("rejects post-9.4 serialization that omits an evidence responsibility owner", async () => {
    const publication = makePublication({
      policyVersion: "9.4",
    });
    publication.cards[0]!.scoreTrace.evidenceResponsibility.summaries =
      publication.cards[0]!.scoreTrace.evidenceResponsibility.summaries.filter(
        (summary) => summary.responsibility !== "published-evidence-expired",
      );

    await expect(
      serializePublication(publication),
    ).rejects.toThrow();
  });

  it("rejects a malformed retired stressStateDigest", async () => {
    const publication = makePublication();
    const stored = await authenticatedPayload(publication, (payload) => ({
      ...payload,
      cards: payload.cards.map((card) => ({
        ...card,
        stressStateDigest: "not-a-digest",
      })),
    }));

    await expect(parsePublication(stored)).rejects.toThrow();
  });

  it("rejects the retired pre-cutover legacy envelope shapes", async () => {
    const publication = makePublication();
    const legacyCandidateWrapper = stableJson({
      candidate: publication,
      retiredReleaseEvidence: [],
    });

    await expect(
      parsePublication(legacyCandidateWrapper),
    ).rejects.toThrow();

    const stored = await serializePublication(publication);
    const shadowKindEnvelope = stableJson({
      ...JSON.parse(stored),
      kind: "safety-score-v9-shadow-envelope",
    });

    await expect(
      parsePublication(shadowKindEnvelope),
    ).rejects.toThrow();
  });

  it("rejects malformed and non-canonical stored JSON before decoding", async () => {
    await expect(parsePublication("{not json")).rejects.toThrow(
      /Malformed Safety Score v9 publication JSON/,
    );
    const publication = makePublication();
    // Reordered envelope keys are valid JSON but fail canonical-envelope validation.
    const stored = JSON.parse(await serializePublication(publication)) as Record<string, unknown>;
    const reordered = JSON.stringify(Object.fromEntries(Object.entries(stored).reverse()));
    expect(JSON.parse(reordered)).toEqual(stored);
    await expect(parsePublication(reordered)).rejects.toThrow(/not canonical/);
  });

  it("projects the storage envelope identity without inflating the body", async () => {
    const publication = makePublication();
    const stored = JSON.parse(await serializePublication(publication)) as { identity: unknown };

    expect(publicationIdentityFromStorageEnvelope(stored.identity)).toEqual({
      model: "v9",
      schemaVersion: 1,
      methodologyVersion: publication.policyVersion,
      policyId: publication.policy.id,
      policyDigest: publication.policy.semanticDigest,
      evaluationBuildDigest: publication.evaluationBuildDigest,
      baseInputGenerationId: publication.baseInputGenerationId,
      publicationGenerationId: publication.publicationGenerationId,
    });
    expect("evaluatorCommitSha" in (stored.identity as Record<string, unknown>)).toBe(false);
    expect(publicationIdentityFromStorageEnvelope({ policyId: "only" })).toBeNull();
    expect(publicationIdentityFromStorageEnvelope(null)).toBeNull();
  });

  it("resolves worker commit SHA from build-time define or tag and rejects invalid/mismatched provenance", async () => {
    const commitSha = "0123456789abcdef0123456789abcdef01234567";
    const otherSha = "fedcba9876543210fedcba9876543210fedcba98";

    expect(resolveWorkerCommitSha(undefined)).toBeUndefined();
    expect(resolveWorkerCommitSha(null)).toBeUndefined();
    expect(resolveWorkerCommitSha({})).toBeUndefined();
    expect(resolveWorkerCommitSha({ tag: "" })).toBeUndefined();
    expect(resolveWorkerCommitSha({ tag: `sha-${commitSha}` })).toBe(commitSha);
    // Build-time embedded SHA survives settings-only Worker versions where Cloudflare clears tag.
    expect(resolveWorkerCommitSha({ tag: "" }, commitSha)).toBe(commitSha);
    expect(resolveWorkerCommitSha(undefined, commitSha)).toBe(commitSha);
    expect(resolveWorkerCommitSha({ tag: `sha-${commitSha}` }, commitSha)).toBe(commitSha);

    for (const invalidTag of [
      commitSha,
      `sha-${commitSha.toUpperCase()}`,
      `sha-${commitSha.slice(0, 39)}`,
      ` sha-${commitSha}`,
      "release-1",
    ]) {
      expect(() => resolveWorkerCommitSha({ tag: invalidTag })).toThrow("worker-commit-sha-tag-invalid");
      expect(() => resolveWorkerCommitSha({ tag: invalidTag }, commitSha)).toThrow("worker-commit-sha-tag-invalid");
    }
    for (const invalidEmbedded of ["", "not-a-sha", commitSha.toUpperCase(), commitSha.slice(0, 39)]) {
      expect(() => resolveWorkerCommitSha({ tag: "" }, invalidEmbedded)).toThrow("worker-commit-sha-invalid");
    }
    expect(() => resolveWorkerCommitSha({ tag: `sha-${otherSha}` }, commitSha)).toThrow("worker-commit-sha-mismatch");

    // Stored publication schema remains strictly unchanged: evaluatorCommitSha belongs only in the private sidecar.
    await expect(
      serializePublication({ ...makePublication(), evaluatorCommitSha: commitSha } as unknown as SafetyScoreV9CurrentResponse),
    ).rejects.toThrow(/Unrecognized key/);

    const pub = makePublication();
    expect("evaluatorCommitSha" in buildSafetyScoreV9PublicationIdentity(pub)).toBe(false);
    const canonicalProvenance = stableJson({
      schemaVersion: 1,
      publicationGenerationId: pub.publicationGenerationId,
      evaluationBuildDigest: pub.evaluationBuildDigest,
      evaluatorCommitSha: commitSha,
      publishedAtSec: pub.publishedAtSec,
    });
    expect(parseSafetyScoreV9PublicationProvenance(canonicalProvenance, { requireCanonical: true })).toEqual({
      schemaVersion: 1,
      publicationGenerationId: pub.publicationGenerationId,
      evaluationBuildDigest: pub.evaluationBuildDigest,
      evaluatorCommitSha: commitSha,
      publishedAtSec: pub.publishedAtSec,
    });
    expect(() => parseSafetyScoreV9PublicationProvenance(`${canonicalProvenance} `, { requireCanonical: true }))
      .toThrow(/not canonical/);
    expect(() => parseSafetyScoreV9PublicationProvenance({
      schemaVersion: 1,
      publicationGenerationId: pub.publicationGenerationId,
      evaluationBuildDigest: pub.evaluationBuildDigest,
      evaluatorCommitSha: "not-a-sha",
      publishedAtSec: pub.publishedAtSec,
    })).toThrow();
  });
});
