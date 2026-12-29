import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { decodeAbiParameters } from "viem/utils";

const ABI_WORD_HEX_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const ZERO_ADDRESS_PATTERN = /^0x0{40}$/;
const PADDED_ADDRESS_WORD_PATTERN = /^0{24}[0-9a-f]{40}$/;
const ABI_WORD_HEX_LENGTH = 64;
type StrictWordDecoder<Value> = (raw: unknown, label: string) => Value;



/**
 * Word-indexed accessor over a raw ABI return payload. The whole payload must
 * be a non-empty multiple of 32 bytes, so a truncated response is rejected
 * rather than silently read past its end.
 */
export function decodeAbiWordAt(
  raw: string | null | undefined,
  index: number,
): `0x${string}` | null {
  if (typeof raw !== "string" || !raw.startsWith("0x") || index < 0) return null;
  const hex = raw.slice(2);
  if (
    hex.length === 0 ||
    hex.length % ABI_WORD_HEX_LENGTH !== 0 ||
    !/^[0-9a-fA-F]+$/.test(hex)
  ) {
    return null;
  }
  const start = index * ABI_WORD_HEX_LENGTH;
  const end = start + ABI_WORD_HEX_LENGTH;
  if (end > hex.length) return null;
  return `0x${hex.slice(start, end)}` as `0x${string}`;
}

export function decodeUint256Word(raw: string | null | undefined): bigint | null {
  if (typeof raw !== "string" || !ABI_WORD_HEX_PATTERN.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}


/**
 * Strict single-word boolean: exactly one ABI word of value 0 or 1. Route
 * pause/shutdown probes use this so a fallback-function echo or packed payload
 * reads as "surface unreadable" (null) instead of as pause evidence.
 */
export function decodeStrictBoolWord(raw: string | null | undefined): boolean | null {
  const value = decodeUint256Word(raw);
  if (value === 0n) return false;
  if (value === 1n) return true;
  return null;
}
export function strictUint256Decoder(adapterKey: string): StrictWordDecoder<bigint> {
  return (raw, label) => {
    const value = decodeUint256Word(typeof raw === "string" ? raw : null);
    if (value == null) {
      throw new Error(`${adapterKey}: ${label} returned malformed uint256 payload`);
    }
    return value;
  };
}

export function strictBoolDecoder(adapterKey: string): StrictWordDecoder<boolean> {
  return (raw, label) => {
    const value = decodeStrictBoolWord(typeof raw === "string" ? raw : null);
    if (value == null) {
      throw new Error(`${adapterKey}: ${label} returned malformed bool payload`);
    }
    return value;
  };
}


export function decodeUint8Word(raw: string | null | undefined): number | null {
  const value = decodeUint256Word(raw);
  if (value == null || value > 255n) return null;
  return Number(value);
}

/**
 * Address word with Solidity `address(uint160(word))` truncation: exactly one
 * ABI word, the upper 12 bytes are discarded unchecked, and the zero address
 * is a valid decode. Output is lowercase.
 */
export function decodeTruncatingAddressWord(
  raw: string | null | undefined,
): `0x${string}` | null {
  if (typeof raw !== "string" || !ABI_WORD_HEX_PATTERN.test(raw)) return null;
  return `0x${raw.slice(-40).toLowerCase()}` as `0x${string}`;
}

/**
 * `decodeTruncatingAddressWord` that rejects the zero address: dirty upper
 * bytes are tolerated, an unset (zero) address reads as unavailable.
 */
export function decodeNonZeroAddressWord(raw: string | null | undefined): `0x${string}` | null {
  const address = decodeTruncatingAddressWord(raw);
  return address == null || ZERO_ADDRESS_PATTERN.test(address) ? null : address;
}

/**
 * Strict address word: the upper 12 bytes must be zero padding, and the zero
 * address is a valid decode rather than a rejection.
 */
export function decodeStrictAddressWord(
  raw: string | null | undefined,
): `0x${string}` | null {
  if (typeof raw !== "string" || !ABI_WORD_HEX_PATTERN.test(raw)) return null;
  const word = raw.slice(2).toLowerCase();
  return PADDED_ADDRESS_WORD_PATTERN.test(word)
    ? (`0x${word.slice(-40)}` as `0x${string}`)
    : null;
}
export function strictAddressDecoder(adapterKey: string): StrictWordDecoder<`0x${string}`> {
  return (raw, label) => {
    const value = decodeStrictAddressWord(typeof raw === "string" ? raw : null);
    if (value == null) {
      throw new Error(`${adapterKey}: ${label} returned malformed address payload`);
    }
    return value;
  };
}


export function decodeAddressArrayWord(raw: string | null | undefined): `0x${string}`[] | null {
  if (typeof raw !== "string" || !raw.startsWith("0x")) return null;
  try {
    const [addresses] = decodeAbiParameters(
      [{ type: "address[]" }],
      raw as `0x${string}`,
    ) as readonly [`0x${string}`[]];
    return addresses.map((address) => address.toLowerCase() as `0x${string}`);
  } catch {
    return null;
  }
}

/**
 * Strict counterpart of `decodeAddressArrayWord`: the head offset must be a
 * whole number of words pointing past the head, every element must carry clean
 * address padding, and the declared length must stay within `maxItems`.
 */
export function decodeStrictAddressArrayWord(
  raw: string | null | undefined,
  options: { maxItems: number },
): `0x${string}`[] | null {
  const offsetBytes = decodeUint256Word(decodeAbiWordAt(raw, 0));
  if (offsetBytes == null || offsetBytes % 32n !== 0n) return null;
  const offsetWords = Number(offsetBytes / 32n);
  if (!Number.isSafeInteger(offsetWords) || offsetWords < 1) return null;
  const length = decodeUint256Word(decodeAbiWordAt(raw, offsetWords));
  if (length == null || length > BigInt(options.maxItems)) return null;
  const lengthNumber = Number(length);
  const addresses: `0x${string}`[] = [];
  for (let index = 0; index < lengthNumber; index += 1) {
    const address = decodeStrictAddressWord(
      decodeAbiWordAt(raw, offsetWords + 1 + index),
    );
    if (address == null) return null;
    addresses.push(address);
  }
  return addresses;
}

export function canonicalEvmHash(value: unknown): `0x${string}` | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return /^0x[0-9a-f]{64}$/.test(normalized) ? (normalized as `0x${string}`) : null;
}

export function decodeAddressResult(
  input: { decode: () => unknown; allowZero?: boolean },
): `0x${string}` | null {
  try {
    return canonicalEvmAddress(
      input.decode(),
      input.allowZero === false ? { allowZero: false } : undefined,
    );
  } catch {
    return null;
  }
}

/**
 * Decode a fixed prefix of 32-byte big-endian uint256 words from a raw hex return
 * payload (returns `null` if truncated or non-hex).
 */
export function decodeUint256Words(
  resultHex: `0x${string}` | null | undefined,
  expectedWords: number,
): bigint[] | null {
  if (!resultHex) return null;
  const body = resultHex.slice(2);
  if (body.length < expectedWords * ABI_WORD_HEX_LENGTH) return null;

  const words: bigint[] = [];
  for (let i = 0; i < expectedWords; i++) {
    try {
      words.push(BigInt(`0x${body.slice(i * ABI_WORD_HEX_LENGTH, (i + 1) * ABI_WORD_HEX_LENGTH)}`));
    } catch {
      return null;
    }
  }
  return words;
}

export function decodeBytes32ArrayWord(
  raw: string | null | undefined,
  options: { maxItems?: number } = {},
): `0x${string}`[] | null {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]*$/.test(raw)) return null;
  const { maxItems } = options;
  if (maxItems != null) {
    if (!Number.isSafeInteger(maxItems) || maxItems < 0 || raw.length < 130) return null;
    try {
      const arrayOffsetBytes = Number(BigInt(`0x${raw.slice(2, 66)}`));
      if (!Number.isSafeInteger(arrayOffsetBytes) || arrayOffsetBytes < 0) return null;
      const arrayLengthWordStart = 2 + arrayOffsetBytes * 2;
      const arrayLengthWordEnd = arrayLengthWordStart + 64;
      if (arrayLengthWordEnd > raw.length) return null;
      const itemCount = BigInt(`0x${raw.slice(arrayLengthWordStart, arrayLengthWordEnd)}`);
      if (itemCount > BigInt(maxItems)) return null;
    } catch {
      return null;
    }
  }
  try {
    const [items] = decodeAbiParameters(
      [{ type: "bytes32[]" }],
      raw as `0x${string}`,
    ) as readonly [`0x${string}`[]];
    return items.map((item) => item.toLowerCase() as `0x${string}`);
  } catch {
    return null;
  }
}
