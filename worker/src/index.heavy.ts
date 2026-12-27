import type { HeavyEnv } from "./lib/env";

const worker = {
  async fetch(request: Request, env: HeavyEnv, ctx?: ExecutionContext): Promise<Response> {
    // Lazy handler initialization keeps the scheduled-only heavy graphs cold
    // when serving the private service-binding canary (and vice versa).
    const { handlePlacedExecutorFetch } = await import("./handlers/scheduled/placed-executor");
    return handlePlacedExecutorFetch(request, env, ctx);
  },
  async scheduled(event: ScheduledEvent, env: HeavyEnv, ctx: ExecutionContext): Promise<void> {
    const eventEntryMs = Date.now();
    // Retain lazy entry initialization without reaching the public runner graph.
    const [{ handleScheduledEvent }, { HEAVY_SLOT_RUNNER_LOADERS }] = await Promise.all([
      import("./handlers/scheduled"),
      import("./handlers/scheduled/heavy-runners"),
    ]);
    return handleScheduledEvent(event, env, ctx, "heavy", HEAVY_SLOT_RUNNER_LOADERS, eventEntryMs);
  },
  async queue(batch: MessageBatch<unknown>, env: HeavyEnv, ctx: ExecutionContext): Promise<void> {
    const eventEntryMs = Date.now();
    const { admitV9Continuation } = await import("./handlers/v9-continuation-admission");
    const admitted = admitV9Continuation(batch, env);
    if (!admitted) return;
    const { loadWorkerCatalogExtensions } = await import("./lib/full-stablecoin-catalog");
    await loadWorkerCatalogExtensions(env, AbortSignal.timeout(15_000));
    const { handleV9Continuation } = await import("./handlers/v9-continuation");
    return handleV9Continuation(admitted, env, ctx, eventEntryMs);
  },
};

export default worker;
