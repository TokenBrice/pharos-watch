// Nightly tier: PR coverage retained by worker/src/cron/reserve-adapters/__tests__/icp-gldt.test.ts
// (the in-process rejection and boundary-fallback case runs on every PR; this nightly test adds
// an external child-process kill deadline for synchronous decoder hangs).
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const SWAP = "6f6ua-hqaaa-aaaar-qairq-cai";

describe("ICP wire codecs (nightly external deadline)", () => {
  it("rejects malformed CBOR under an external process deadline and preserves boundary fallback", { tags: ["nightly"], timeout: 15_000 }, async () => {
    // A synchronous decoder hang cannot be interrupted by a Vitest/AbortSignal timer
    // in that same process. The parent owns this child's kill deadline.
    const source = new URL("../icp.ts", import.meta.url).href;
    const script = `
      import assert from "node:assert/strict";
      import { once } from "node:events";
      import { queryIcpCanister } from ${JSON.stringify(source)};
      const malformed = [
        "", "5f", "5f58", "5f5801", "5f4100", "5f6100ff", "5f5fff",
        "58", "5900", "5a000000", "5bffffffffffffffff", "5b0000000000000002ff",
        "7bffffffffffffffff", "9bffffffffffffffff", "bbffffffffffffffff",
        "9f", "bf6161", "81", "a100", "81".repeat(10000) + "00",
      ];
      const options = {
        canisterId: ${JSON.stringify(SWAP)}, methodName: "get_swap_configs",
        arg: new Uint8Array(), signal: new AbortController().signal,
      };
      const controller = new AbortController();
      const aborted = once(controller.signal, "abort");
      // Real timer integration: fake timers cannot expose event-loop starvation.
      setTimeout(() => controller.abort(), 0);
      for (const hex of malformed) {
        let calls = 0;
        globalThis.fetch = async () => {
          calls++;
          return new Response(Buffer.from(hex, "hex"));
        };
        await assert.rejects(queryIcpCanister(options), /icp:/);
        assert.equal(calls, 2);
      }
      const valid = Buffer.from("a266737461747573677265706c696564657265706c79a1636172674144", "hex");
      let fallbackCalls = 0;
      globalThis.fetch = async () => new Response(++fallbackCalls === 1 ? Buffer.from("5f", "hex") : valid);
      assert.deepEqual(Array.from((await queryIcpCanister(options)).reply), [68]);
      assert.equal(fallbackCalls, 2);
      // Indefinite maps and chunked byte strings remain valid envelopes.
      globalThis.fetch = async () => new Response(Buffer.from(
        "bf66737461747573677265706c696564657265706c79bf636172675f4144ffffff", "hex"));
      assert.deepEqual(Array.from((await queryIcpCanister(options)).reply), [68]);
      await aborted;
      assert.equal(controller.signal.aborted, true);
      console.log(JSON.stringify({ rejected: malformed.length, fallbackCalls, abortTimerRan: true }));
    `;
    const { stdout } = await promisify(execFile)(process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", script],
      { timeout: 10_000, killSignal: "SIGKILL", cwd: fileURLToPath(new URL("../../../../../", import.meta.url).href) });
    expect(JSON.parse(stdout)).toEqual({ rejected: 20, fallbackCalls: 2, abortTimerRan: true });
  });
});
