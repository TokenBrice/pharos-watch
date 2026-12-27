import { createHash } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { PublicSnapshotArchiveRow } from "@shared/lib/public-snapshot-archive";
import { handleSnapshotCoin, handleSnapshotDay, handleSnapshotsIndex } from "../../src/api/snapshot";

// Only the D1 read operations used by the handlers. Run their SQL unchanged.
function reader(sqlite: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      return {
        bind: (...args: SQLInputValue[]) => ({
          first: async () => statement.get(...args) ?? null,
          all: async () => ({ results: statement.all(...args) }),
        }),
      };
    },
  } as unknown as D1Database;
}

async function compareResponses(inline: Response, archive: Response, etag: string, label: string) {
  const body = Buffer.from(await inline.arrayBuffer());
  const archived = Buffer.from(await archive.arrayBuffer());
  if (inline.status !== 200 || archive.status !== 200 || inline.headers.get("etag") !== etag
    || archive.headers.get("etag") !== etag || !body.equals(archived)) {
    throw new Error(`restore-response-parity-drift:${label}`);
  }
  return body;
}

/** Exercise both storage paths independently so an overlap fallback cannot earn a receipt. */
export async function verifySnapshotReaders(path: string, rows: readonly PublicSnapshotArchiveRow[]) {
  const inline = new DatabaseSync(path, { readOnly: true });
  const archive = new DatabaseSync(path, { readOnly: true });
  try {
    inline.exec("CREATE TEMP VIEW public_snapshot_archive AS SELECT * FROM main.public_snapshot_archive WHERE 0");
    archive.exec("CREATE TEMP VIEW public_snapshots AS SELECT * FROM main.public_snapshots WHERE 0");
    const source = reader(inline);
    const restored = reader(archive);
    const payload = inline.prepare("SELECT payload_gz FROM public_snapshots WHERE snapshot_date = ?");
    let cursor: string | null = null;
    for (const row of [...rows].reverse()) {
      const date = row.snapshot_date;
      const compressed = payload.get(date)!.payload_gz as Uint8Array;
      // The scratch copy was verified byte-for-byte against R2. Replay it locally
      // for every coin instead of repeatedly downloading the same object.
      const bucket = {
        get: async (key: string) => key === row.object_key ? {
          size: compressed.byteLength, body: new Response(compressed).body,
        } : null,
      } as unknown as R2Bucket;
      const body = await compareResponses(
        await handleSnapshotDay(source, date), await handleSnapshotDay(restored, date, undefined, bucket),
        `"${row.content_hash}"`, date,
      );
      if (createHash("sha256").update(body).digest("hex") !== row.content_hash) throw new Error(`restore-day-drift:${date}`);
      const { stablecoins } = JSON.parse(body.toString("utf8")) as { stablecoins: { id: string }[] };
      if (!stablecoins.length) throw new Error(`restore-no-coin-projections:${date}`);
      for (const { id } of stablecoins) {
        await compareResponses(
          await handleSnapshotCoin(source, date, id), await handleSnapshotCoin(restored, date, id, undefined, bucket),
          `"${row.content_hash}-${id}"`, `${date}:${id}`,
        );
      }
      const url = new URL("https://api.pharos.watch/api/snapshots/index?limit=1");
      if (cursor) url.searchParams.set("cursor", cursor);
      const a = await handleSnapshotsIndex(source, url);
      const b = await handleSnapshotsIndex(restored, url);
      const text = await a.text();
      const page = JSON.parse(text) as { snapshots: { snapshotDate: string }[]; pagination: { hasMore: boolean; nextCursor: string | null } };
      const more = date !== rows[0]!.snapshot_date;
      if (a.status !== 200 || b.status !== 200 || text !== await b.text()
        || page.snapshots.length !== 1 || page.snapshots[0]?.snapshotDate !== date
        || page.pagination.hasMore !== more || page.pagination.nextCursor !== (more ? date : null)) {
        throw new Error(`restore-pagination-boundary-drift:${date}`);
      }
      cursor = page.pagination.nextCursor;
    }
  } finally {
    inline.close();
    archive.close();
  }
}
