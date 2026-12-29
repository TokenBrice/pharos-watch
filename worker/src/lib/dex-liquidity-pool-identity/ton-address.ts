// TEP-2 mainnet addresses. Only the presentation flags and checksum differ
// between bounceable and non-bounceable encodings of the same workchain/account.
function checksum(bytes: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < 34; i++) {
    crc ^= bytes[i]! << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  return crc;
}

function friendly(bytes: Uint8Array, tag: number): string {
  bytes[0] = tag;
  const crc = checksum(bytes);
  bytes[34] = crc >> 8;
  bytes[35] = crc & 255;
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_");
}

function decode(address: string): Uint8Array | null {
  const raw = /^(0|-1):([\da-f]{64})$/i.exec(address);
  if (raw) {
    const bytes = new Uint8Array(36);
    bytes[1] = Number(raw[1]);
    for (let i = 0; i < 32; i++) bytes[i + 2] = parseInt(raw[2]!.slice(i * 2, i * 2 + 2), 16);
    return bytes;
  }
  if (!/^[\w+\/-]{48}$/.test(address)) return null;
  const binary = atob(address.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  if ((bytes[0] !== 0x11 && bytes[0] !== 0x51) || (bytes[1] !== 0 && bytes[1] !== 255)) return null;
  return checksum(bytes) === bytes[34]! * 256 + bytes[35]! ? bytes : null;
}

export function canonicalTonAddress(address: string): string | null {
  const bytes = decode(address.trim());
  return bytes && friendly(bytes, 0x11);
}

/** Cheap prefilter only. The scanner rechecks decoded asset identities after parsing. */
export function tonAddressVariants(address: string): string[] {
  const bytes = decode(address.trim());
  if (!bytes) return [];
  const hex = Array.from(bytes.slice(2, 34), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const variants = [friendly(bytes, 0x11), friendly(bytes, 0x51)];
  return [...variants, ...variants.map((s) => s.replaceAll("-", "+").replaceAll("_", "/")),
    `${bytes[1] === 255 ? -1 : 0}:${hex}`];
}
