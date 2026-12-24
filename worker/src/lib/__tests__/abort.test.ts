import { afterEach, describe, expect, it, vi } from "vitest";
import { rethrowIfAborted, sleepWithSignal, throwIfAborted, yieldToEventLoop } from "../abort";

describe("abort helpers", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("preserves the original abort exception and prioritizes the signal reason", async () => {
    const abort = new DOMException("cancelled", "AbortError");
    const signal = AbortSignal.abort(new Error("deadline"));
    await expect(async () => rethrowIfAborted(abort)).rejects.toBe(abort);
    await expect(async () => rethrowIfAborted(abort, signal)).rejects.toBe(signal.reason);
  });

  it("throws only when the signal is aborted", () => {
    expect(() => throwIfAborted()).not.toThrow();

    const controller = new AbortController();
    controller.abort("nope");
    expect(() => throwIfAborted(controller.signal)).toThrow("nope");
  });

  it("returns immediately for non-positive sleeps and resolves timed waits", async () => {
    await expect(sleepWithSignal(0)).resolves.toBeUndefined();

    vi.useFakeTimers();
    const promise = sleepWithSignal(25);
    await vi.advanceTimersByTimeAsync(25);
    await expect(promise).resolves.toBeUndefined();
  });

  it("rejects a pending sleep when the signal aborts", async () => {
    const controller = new AbortController();
    const promise = sleepWithSignal(1_000, controller.signal);
    controller.abort("cancelled");

    await expect(promise).rejects.toThrow("cancelled");
  });

  it("yields to the event loop and honors aborts", async () => {
    await expect(yieldToEventLoop()).resolves.toBeUndefined();

    const controller = new AbortController();
    const aborted = yieldToEventLoop(controller.signal);
    controller.abort("stop");
    await expect(aborted).rejects.toThrow("stop");
  });
});
