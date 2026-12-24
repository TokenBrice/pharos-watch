import { R2ObjectExistsError, type R2ObjectClient, type R2PutOptions } from "../lib/r2-object-client";
import { decodeD1Envelopes, type D1Client } from "../lib/remote-d1";

export function selectSingleD1Statement(client: Pick<D1Client, "queryRaw">, sql: string, label: string) {
  const statements = decodeD1Envelopes(JSON.parse(client.queryRaw(sql)));
  if (statements.length !== 1) throw new Error(`${label}-query-envelope-invalid`);
  const statement = statements[0]!;
  if (statement.success !== true) throw new Error(`${label}-query-failed`);
  return statement.results;
}

export async function putImmutableVerified(
  client: Pick<R2ObjectClient, "get" | "put">, key: string, body: Uint8Array,
  options: R2PutOptions, verification: {
    allowExisting: boolean;
    readAfterWrite: boolean;
    mismatch: (stored: Buffer | null, reused: boolean) => Error;
  },
): Promise<"written" | "reused"> {
  let reused = false;
  try {
    await client.put(key, body, { ...options, ifNoneMatch: "*" });
  } catch (error) {
    if (!(error instanceof R2ObjectExistsError) || !verification.allowExisting) throw error;
    reused = true;
  }
  if (reused || verification.readAfterWrite) {
    const stored = await client.get(key);
    if (!stored || !stored.equals(body)) throw verification.mismatch(stored, reused);
  }
  return reused ? "reused" : "written";
}
