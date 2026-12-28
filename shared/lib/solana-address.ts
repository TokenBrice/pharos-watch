const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** A Solana address encodes exactly 32 bytes. Each leading Base58 "1" supplies one zero byte. */
export function isSolanaPublicKey(value: unknown): value is string {
  if (typeof value !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return false;
  let decoded = 0n;
  for (const char of value) decoded = decoded * 58n + BigInt(BASE58_ALPHABET.indexOf(char));
  const leadingZeroBytes = value.match(/^1*/)?.[0].length ?? 0;
  const significantBytes = decoded === 0n ? 0 : Math.ceil(decoded.toString(16).length / 2);
  return leadingZeroBytes + significantBytes === 32;
}
