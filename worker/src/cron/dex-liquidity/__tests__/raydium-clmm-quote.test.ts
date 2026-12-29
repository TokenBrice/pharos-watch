import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { restoreSolanaAccountDataTuple } from "@shared/lib/__tests__/gzip-fixture.test-support";
import fixture from "./fixtures/raydium-slot-449058549.json";
import pinned from "./fixtures/raydium-wave4-simulation.json";
import whirlpoolFixture from "./fixtures/whirlpool-slot-449058549.json";
import whirlpoolPinned from "./fixtures/solana-clmm-wave4-pinned.json";
import { tickSqrtPrice } from "../../../lib/solana-whirlpool/amm-math";
import { decodeRaydiumPool, decodeRaydiumTickArray, fetchRaydiumSnapshot, quoteRaydiumExactIn, raydiumTickArrayAddress, raydiumTickSqrtPrice, type RaydiumSnapshot } from "../../../lib/dex-market-primitives/raydium-clmm-quote";
import {
  decodeWhirlpool, decodeWhirlpoolTickArray, fetchWhirlpoolSnapshot,
  quoteWhirlpoolExactIn, tickArrayStarts, whirlpoolTickArrayAddress,
  type WhirlpoolSnapshot,
} from "../../../lib/solana-whirlpool/whirlpool-quote";

const accounts = Object.fromEntries(Object.entries(fixture.accounts).map(([address, account]) => [address, {
  ...account, data: restoreSolanaAccountDataTuple([account.data[0], account.data[1]]),
}]));
const bytes = (address: string) => Uint8Array.from(Buffer.from(accounts[address].data[0], "base64"));
function replay(): RaydiumSnapshot {
  const pool = decodeRaydiumPool(bytes(fixture.poolAddress), fixture.slot);
  return {
    pool, poolAddress: fixture.poolAddress, slot: fixture.slot, configSlot: fixture.slot, bitmapSlot: fixture.slot,
    feeRate: new DataView(bytes(pool.config).buffer).getUint32(47, true), initializedStarts: [-60, 0],
    dependencyAddresses: [pool.config, ...Object.keys(accounts).filter((address) => bytes(address).length === 1832)],
    tickArrays: Object.keys(accounts).filter((address) => bytes(address).length === 10240).map((address) => decodeRaydiumTickArray(bytes(address), address, fixture.poolAddress, pool.tickSpacing, fixture.slot)),
    mints: [pool.tokenMintA, pool.tokenMintB].map((address) => ({ slot: fixture.slot, address, account: { owner: accounts[address].owner, data: bytes(address) } })),
  };
}

function replaySimulation(capture: typeof pinned.snapshots[number]): RaydiumSnapshot {
  const raw = z.record(z.string(), z.object({ owner: z.string(), data: z.tuple([z.string(), z.string()]).transform(restoreSolanaAccountDataTuple) })).parse(capture.accounts);
  const data = (address: string) => Uint8Array.from(Buffer.from(raw[address].data[0], "base64"));
  const pool = decodeRaydiumPool(data(capture.poolAddress), capture.slot);
  return {
    pool, poolAddress: capture.poolAddress, slot: capture.slot, configSlot: capture.slot, bitmapSlot: capture.slot,
    feeRate: capture.feeRate, initializedStarts: capture.initializedStarts,
    dependencyAddresses: [pool.config, ...Object.keys(raw).filter((address) => data(address).length === 1832)],
    tickArrays: Object.keys(raw).filter((address) => data(address).length === 10240).map((address) =>
      decodeRaydiumTickArray(data(address), address, capture.poolAddress, pool.tickSpacing, capture.slot)),
    mints: [pool.tokenMintA, pool.tokenMintB].map((address) => ({ slot: capture.slot, address, account: { owner: raw[address].owner, data: data(address) } })),
  };
}
afterEach(() => vi.unstubAllGlobals());

describe("native Raydium CLMM exact-in", () => {
  it("derives captured negative and positive tick-array PDAs with BE seeds", async () => {
    for (const array of replay().tickArrays) expect(await raydiumTickArrayAddress(fixture.poolAddress, array.startTickIndex)).toBe(array.address);
  });
  it("crosses signed liquidity with exact input and fee rounding", () => {
    const snapshot = replay();
    snapshot.pool = { ...snapshot.pool, tickCurrentIndex: 0, sqrtPrice: raydiumTickSqrtPrice(0), liquidity: 1000000000n };
    snapshot.feeRate = 3000;
    snapshot.initializedStarts = [-60, 0];
    snapshot.tickArrays = [-60, 0].map((startTickIndex) => ({ slot: fixture.slot, address: String(startTickIndex), startTickIndex, ticks: Array.from({ length: 60 }, () => ({ initialized: false, liquidityNet: 0n })) }));
    snapshot.tickArrays[0].ticks[59] = { initialized: true, liquidityNet: 500000000n };
    snapshot.tickArrays[0].ticks[0] = { initialized: true, liquidityNet: 500000000n };
    // Raydium Q64 step to -1, subtract 500m liquidity, then partial step toward -60.
    expect(quoteRaydiumExactIn(snapshot, snapshot.pool.tokenMintA, 100000n).amountOut).toBe(99686n);
    snapshot.tickArrays[0].ticks[59].liquidityNet = -500000000n;
    expect(quoteRaydiumExactIn(snapshot, snapshot.pool.tokenMintA, 100000n).amountOut).toBe(99689n);
  });
  it("rejects missing initialized arrays rather than assuming constant liquidity", () => {
    const snapshot = replay(); snapshot.tickArrays = [];
    expect(() => quoteRaydiumExactIn(snapshot, fixture.tokenMintIn, 1000000000n)).toThrow("Missing required");
  });
  it("rejects mixed config, mint, bitmap and tick slots", () => {
    for (const corrupt of [
      (s: RaydiumSnapshot) => { s.configSlot++; },
      (s: RaydiumSnapshot) => { s.bitmapSlot++; },
      (s: RaydiumSnapshot) => { s.mints[0].slot++; },
      (s: RaydiumSnapshot) => { s.tickArrays[0].slot++; },
    ]) {
      const snapshot = replay(); corrupt(snapshot);
      expect(() => quoteRaydiumExactIn(snapshot, fixture.tokenMintIn, 1000000000n)).toThrow("Mixed Raydium");
    }
  });
  it("fails closed on zero liquidity, partial coverage and transfer-fee capable mints", () => {
    const empty = replay(); empty.pool.liquidity = 0n;
    expect(() => quoteRaydiumExactIn(empty, fixture.tokenMintIn, 1000000000n)).toThrow("zero liquidity");
    expect(() => quoteRaydiumExactIn(replay(), fixture.tokenMintIn, (1n << 64n) - 1n)).toThrow();
    const transferFee = replay(); transferFee.mints[0].account.owner = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
    expect(() => quoteRaydiumExactIn(transferFee, fixture.tokenMintIn, 1000000000n)).toThrow("Token-2022");
  });
  it("rejects unsupported dynamic fees and limit-order state", () => {
    const pool = bytes(fixture.poolAddress); pool[1096] = 1;
    expect(() => decodeRaydiumPool(pool, fixture.slot)).toThrow("dynamic");
    const array = replay().tickArrays[0]; const data = bytes(array.address); data[44 + 124] = 1;
    expect(() => decodeRaydiumTickArray(data, array.address, fixture.poolAddress, 1, fixture.slot)).toThrow("limit orders");
  });

  it("rejects disabled trading and invalid initialized ticks", () => {
    const pool = bytes(fixture.poolAddress); pool[389] |= 16;
    expect(() => decodeRaydiumPool(pool, fixture.slot)).toThrow("swaps disabled");
    const array = replay().tickArrays[0];
    const data = bytes(array.address);
    const index = array.ticks.findIndex((tick) => tick.initialized);
    new DataView(data.buffer).setInt32(44 + index * 168, 443637, true);
    expect(() => decodeRaydiumTickArray(data, array.address, fixture.poolAddress, 1, fixture.slot)).toThrow("tick liquidity");
  });

  it.each([{ id: 2 }, { error: { code: -1 } }, { jsonrpc: "1.0" }])("rejects an invalid bank envelope %o", async (override) => {
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const addresses = JSON.parse(String(init.body)).params[0] as string[];
      return Response.json({ jsonrpc: "2.0", id: 1, ...override, result: {
        context: { slot: fixture.slot }, value: addresses.map((address) => accounts[address] ?? null),
      } });
    });
    await expect(fetchRaydiumSnapshot(fixture.poolAddress, replay().pool, fixture.tokenMintIn, new AbortController().signal)).rejects.toThrow("Solana census failed");
  });

  it("rejects an RPC bank older than the required mint/discovery context", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: fixture.slot - 1 }, value: body.params[0].map((address: string) => accounts[address] ?? null) } }));
    }));
    await expect(fetchRaydiumSnapshot(fixture.poolAddress, replay().pool, fixture.tokenMintIn, new AbortController().signal)).rejects.toThrow("context");
  });
  it("quotes only the final coherent bank snapshot through bounded sequential RPC", async () => {
    let active = 0; let peak = 0;
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      active++; peak = Math.max(peak, active);
      const body = JSON.parse(String(init.body));
      expect(body.params[0].length).toBeLessThanOrEqual(8);
      await Promise.resolve(); active--;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: fixture.slot }, value: body.params[0].map((address: string) => accounts[address] ?? null) } }));
    });
    vi.stubGlobal("fetch", fetch);
    const snapshot = await fetchRaydiumSnapshot(fixture.poolAddress, replay().pool, fixture.tokenMintIn, new AbortController().signal);
    expect(quoteRaydiumExactIn(snapshot, fixture.tokenMintIn, BigInt(fixture.amountIn))).toEqual({ amountOut: 999152114n, slot: fixture.slot });
    expect(snapshot.dependencyAddresses).toContain(snapshot.pool.config);
    expect(snapshot.dependencyAddresses).toHaveLength(2);
    expect(peak).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([30720, -30780])("discovers and quotes an initialized extension-bitmap array at %s", async (start) => {
    const source = replay();
    const poolData = bytes(fixture.poolAddress);
    const sqrt = raydiumTickSqrtPrice(start);
    const liquidity = 1000000000000n;
    const put = (data: Uint8Array, offset: number, value: bigint, length: number) => {
      for (let i = 0; i < length; i++, value >>= 8n) data[offset + i] = Number(value & 255n);
    };
    put(poolData, 237, liquidity, 16); put(poolData, 253, sqrt, 16);
    new DataView(poolData.buffer).setInt32(269, start, true);
    poolData.fill(0, 904, 1032);
    const bitmapAddress = Object.keys(accounts).find((address) => bytes(address).length === 1832)!;
    const bitmap = bytes(bitmapAddress); bitmap.fill(0, 40);
    if (start > 0) bitmap[40] = 1;
    else bitmap[936 + 63] = 128;
    const arrayAddress = await raydiumTickArrayAddress(fixture.poolAddress, start);
    const arrayData = bytes(source.tickArrays[0].address); arrayData.fill(0, 44);
    new DataView(arrayData.buffer).setInt32(40, start, true);
    new DataView(arrayData.buffer).setInt32(44 + 168, start + 1, true);
    put(arrayData, 44 + 168 + 20, liquidity, 16); arrayData[10124] = 1;
    const changed = new Map([[fixture.poolAddress, poolData], [bitmapAddress, bitmap], [arrayAddress, arrayData]]);
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: fixture.slot }, value: body.params[0].map((address: string) =>
        changed.has(address) ? { owner: accounts[fixture.poolAddress].owner, executable: false, data: [Buffer.from(changed.get(address)!).toString("base64"), "base64"] } : accounts[address] ?? null) } }));
    }));
    const snapshot = await fetchRaydiumSnapshot(fixture.poolAddress, decodeRaydiumPool(poolData, fixture.slot), source.pool.tokenMintB, new AbortController().signal);
    const amount = 100000n;
    const next = sqrt + (amount * BigInt(1000000 - source.feeRate) / 1000000n) * (1n << 64n) / liquidity;
    const expected = liquidity * (next - sqrt) * (1n << 64n) / (sqrt * next);
    expect(quoteRaydiumExactIn(snapshot, source.pool.tokenMintB, amount).amountOut).toBe(expected);
  });
});

describe.each(pinned.snapshots)("deployed Raydium $symbol at slot $slot", (capture) => {
  it.each(capture.points)("matches actual same-slot swap execution at raw input $amountIn", (point) => {
    const snapshot = replaySimulation(capture);
    if ("amountOut" in point && typeof point.amountOut === "string") {
      expect(quoteRaydiumExactIn(snapshot, capture.tokenMintIn, BigInt(point.amountIn))).toEqual({
        slot: capture.slot, amountOut: BigInt(point.amountOut),
      });
    } else {
      // These deployed executions explicitly rejected the same captured
      // bounded arrays. They do not certify complete market exhaustion.
      expect(() => quoteRaydiumExactIn(snapshot, capture.tokenMintIn, BigInt(point.amountIn))).toThrow();
    }
  });
});

describe("Whirlpool", () => {
  const fixture = whirlpoolFixture;
  const pinned = whirlpoolPinned;

  const accounts = Object.fromEntries(Object.entries(fixture.accounts).map(([address, account]) => [address, {
    ...account, data: restoreSolanaAccountDataTuple([account.data[0], account.data[1]]),
  }]));

  function replay(): WhirlpoolSnapshot {
    const entries = Object.entries(accounts);
    const poolBytes = Uint8Array.from(Buffer.from(accounts[fixture.poolAddress].data[0], "base64"));
    const pool = decodeWhirlpool(poolBytes, fixture.slot);
    return {
      slot: fixture.slot, poolAddress: fixture.poolAddress, pool,
      tickArrays: entries.filter(([address]) => address !== fixture.poolAddress).map(([address, account]) =>
        decodeWhirlpoolTickArray(Uint8Array.from(Buffer.from(account.data[0], "base64")), address, fixture.poolAddress, pool.tickSpacing, fixture.slot)),
    };
  }

  function replayPinned(capture: typeof pinned.snapshots[number]): WhirlpoolSnapshot {
    const raw = z.record(z.string(), z.object({ data: z.tuple([z.string(), z.string()]).transform(restoreSolanaAccountDataTuple) })).parse(capture.accounts);
    const bytes = (address: string) => Uint8Array.from(Buffer.from(raw[address].data[0], "base64"));
    const pool = decodeWhirlpool(bytes(capture.poolAddress), capture.slot);
    return {
      slot: capture.slot, poolAddress: capture.poolAddress, pool,
      tickArrays: Object.keys(raw).filter((address) => address !== capture.poolAddress).map((address) =>
        decodeWhirlpoolTickArray(bytes(address), address, capture.poolAddress, pool.tickSpacing, capture.slot)),
    };
  }
  afterEach(() => vi.unstubAllGlobals());

  describe("native Whirlpool exact-in quotes", () => {
    it("derives the recorded dynamic tick-array PDAs including negative indices", async () => {
      const snapshot = replay();
      expect(tickArrayStarts(snapshot.pool.tickCurrentIndex, snapshot.pool.tickSpacing, true)).toEqual([-88, -176, -264]);
      for (const array of snapshot.tickArrays) expect(await whirlpoolTickArrayAddress(fixture.poolAddress, array.startTickIndex)).toBe(array.address);
    });

    it("quotes the same captured liquidity after fixed-layout tick-array encoding", () => {
      const snapshot = replay();
      snapshot.tickArrays = snapshot.tickArrays.map((array) => {
        const dynamic = Buffer.from(accounts[array.address].data[0], "base64");
        const fixed = Buffer.alloc(9988);
        fixed.set([69, 97, 189, 190, 110, 7, 66, 187]);
        dynamic.copy(fixed, 8, 8, 12);
        dynamic.copy(fixed, 9956, 12, 44);
        let offset = 60;
        for (let i = 0; i < 88; i++) {
          const size = dynamic[offset] === 1 ? 113 : 1;
          dynamic.copy(fixed, 12 + i * 113, offset, offset + size);
          offset += size;
        }
        return decodeWhirlpoolTickArray(fixed, array.address, fixture.poolAddress, 1, fixture.slot);
      });
      expect(quoteWhirlpoolExactIn(snapshot, fixture.tokenMintIn, BigInt(fixture.amountIn)).amountOut).toBe(999660000n);
    });

    it("crosses initialized liquidity ticks with exact fee rounding", () => {
      const snapshot = replay();
      snapshot.pool = { ...snapshot.pool, sqrtPrice: tickSqrtPrice(0), tickCurrentIndex: 0, liquidity: 1000000000n, feeRate: 3000 };
      const ticks = Array.from({ length: 88 }, () => ({ initialized: false, liquidityNet: 0n }));
      ticks[87] = { initialized: true, liquidityNet: 500000000n };
      snapshot.tickArrays = [
        { slot: fixture.slot, address: "current", startTickIndex: 0, ticks: Array.from({ length: 88 }, () => ({ initialized: false, liquidityNet: 0n })) },
        { slot: fixture.slot, address: "previous", startTickIndex: -88, ticks },
        { slot: fixture.slot, address: "earlier", startTickIndex: -176, ticks: Array.from({ length: 88 }, () => ({ initialized: false, liquidityNet: 0n })) },
      ];
      // Independently computed by Orca SDK computeSwapStep at tick -1, then -88.
      expect(quoteWhirlpoolExactIn(snapshot, snapshot.pool.tokenMintA, 100000n).amountOut).toBe(99686n);
    });

    it.each([true, false])("does not charge extra rounding at empty array boundaries (aToB=%s)", (aToB) => {
      const snapshot = replay();
      snapshot.pool = { ...snapshot.pool, sqrtPrice: tickSqrtPrice(0), tickCurrentIndex: 0, liquidity: 1000000000n, feeRate: 3000 };
      snapshot.tickArrays = tickArrayStarts(0, 1, aToB).map((startTickIndex) => ({
        slot: fixture.slot, address: String(startTickIndex), startTickIndex,
        ticks: Array.from({ length: 88 }, () => ({ initialized: false, liquidityNet: 0n })),
      }));
      // SDK computeSwapStep against the final covered tick, with no initialized ticks.
      expect(quoteWhirlpoolExactIn(snapshot, aToB ? snapshot.pool.tokenMintA : snapshot.pool.tokenMintB, 5000000n).amountOut).toBe(4960273n);
    });

    it("rejects a missing required array rather than extrapolating current liquidity", () => {
      const snapshot = replay();
      snapshot.tickArrays = snapshot.tickArrays.slice(1);
      expect(() => quoteWhirlpoolExactIn(snapshot, fixture.tokenMintIn, 1000000000n)).toThrow();
    });

    it("rejects zero liquidity", () => {
      const snapshot = replay();
      snapshot.pool.liquidity = 0n;
      expect(() => quoteWhirlpoolExactIn(snapshot, fixture.tokenMintIn, 1000000000n)).toThrow();
    });

    it("rejects mixed account slots", () => {
      const snapshot = replay();
      snapshot.tickArrays[0].slot++;
      expect(() => quoteWhirlpoolExactIn(snapshot, fixture.tokenMintIn, 1000000000n)).toThrow();
    });

    it("rejects amounts beyond the bounded window without returning a partial fill", () => {
      expect(() => quoteWhirlpoolExactIn(replay(), fixture.tokenMintIn, (1n << 64n) - 1n)).toThrow();
    });

    it("rejects adaptive-fee pools instead of applying the static fee formula", () => {
      const bytes = Uint8Array.from(Buffer.from(accounts[fixture.poolAddress].data[0], "base64"));
      bytes[43] = 2;
      expect(() => decodeWhirlpool(bytes, fixture.slot)).toThrow();
    });

    it("rejects a bank older than discovery or the independently read mint bank", async () => {
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: fixture.slot - 1 }, value: body.params[0].map((address: string) => accounts[address] ?? null) } }));
      }));
      await expect(fetchWhirlpoolSnapshot(fixture.poolAddress, replay().pool, new AbortController().signal)).rejects.toThrow("context");
      await expect(fetchWhirlpoolSnapshot(fixture.poolAddress, { ...replay().pool, slot: fixture.slot - 2 }, new AbortController().signal, undefined, fixture.slot)).rejects.toThrow("context");
    });

    it("rejects discovery mint drift at the snapshot boundary", async () => {
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: fixture.slot }, value: body.params[0].map((address: string) => accounts[address] ?? null) } }));
      }));
      const discovery = replay().pool;
      await expect(fetchWhirlpoolSnapshot(fixture.poolAddress, { ...discovery, tokenMintA: discovery.tokenMintB, tokenMintB: discovery.tokenMintA }, new AbortController().signal)).rejects.toThrow("identity changed");
    });

    it("fetches one coherent bounded quote batch and carries its returned slot", async () => {
      const discovery = replay().pool;
      const mintData = new Uint8Array(82); mintData[44] = 6; mintData[45] = 1;
      const mintAccount = { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", executable: false, data: [Buffer.from(mintData).toString("base64"), "base64"] };
      const fetch = vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        expect(body.method).toBe("getMultipleAccounts");
        expect(body.params[0].length).toBeLessThanOrEqual(8);
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: fixture.slot }, value: body.params[0].map((address: string) =>
          accounts[address] ?? ([discovery.tokenMintA, discovery.tokenMintB].includes(address) ? mintAccount : null)) } }));
      });
      vi.stubGlobal("fetch", fetch);
      const snapshot = await fetchWhirlpoolSnapshot(fixture.poolAddress, discovery, new AbortController().signal);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(quoteWhirlpoolExactIn(snapshot, fixture.tokenMintIn, BigInt(fixture.amountIn))).toEqual({ amountOut: 999660000n, slot: fixture.slot });
    });
  });

  describe.each(pinned.snapshots)("real pinned $symbol at slot $slot", (capture) => {
    it("preserves the exact fee, sqrt-price and active liquidity primitives", () => {
      expect(replayPinned(capture).pool).toMatchObject({
        slot: capture.slot, feeRate: capture.feeRate, sqrtPrice: BigInt(capture.sqrtPrice),
        liquidity: BigInt(capture.liquidity), tickCurrentIndex: capture.tickCurrentIndex, tickSpacing: capture.tickSpacing,
      });
    });

    it.each(capture.points)("matches the official Rust-core quote for raw input $amountIn", (point) => {
      const quote = () => quoteWhirlpoolExactIn(replayPinned(capture), capture.tokenMintIn, BigInt(point.amountIn));
      if ("amountOut" in point && typeof point.amountOut === "string") {
        expect(quote()).toEqual({ slot: capture.slot, amountOut: BigInt(point.amountOut) });
      } else {
        // The independent core also rejects these bounded tick windows. This
        // establishes no full fill, not complete market exhaustion or zero.
        expect(quote).toThrow();
      }
    });
  });

  it("crosses real ONyc initialized ticks rather than extrapolating initial liquidity", () => {
    const capture = pinned.snapshots.find((snapshot) => snapshot.symbol === "ONYC / USDC")!;
    const snapshot = replayPinned(capture);
    expect(quoteWhirlpoolExactIn(snapshot, capture.tokenMintIn, 1000000000000n).amountOut).toBe(867319257108652n);
    snapshot.tickArrays = snapshot.tickArrays.map((array) => ({
      ...array, ticks: array.ticks.map((tick) => ({ ...tick, liquidityNet: 0n })),
    }));
    expect(quoteWhirlpoolExactIn(snapshot, capture.tokenMintIn, 1000000000000n).amountOut).not.toBe(867319257108652n);
  });
});
