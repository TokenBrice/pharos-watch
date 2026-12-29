import { join } from "node:path";
import { expect, it } from "vitest";
import { collectRuntimeEnvReads, collectSourceEnvKeys } from "../ci/check-env-contract.ts";
import { withTempRepo } from "./helpers/test-state";

it("retains escaped binding and public names through the syntax prefilter", () => {
  withTempRepo("env-escaped", {
    "worker/src/env.ts": String.raw`const { WORKER_KEY } = \u0065nv;`,
    "functions/proxy.ts": String.raw`context.e\u006ev.PAGES_KEY;`,
    "src/public.ts": String.raw`process.env.NEXT_\u0050UBLIC_FLAG;`,
    "src/computed.ts": String.raw`process.env["\x4eEXT_PUBLIC_COMPUTED"];`,
    "src/identity.ts": String.raw`process.env["NEXT_PU\BLIC_IDENTITY"];`,
    "src/continued.ts": "process.env[\"NEXT_\\\nPUBLIC_CONTINUED\"];\n",
  }, (root) => {
    const reads = collectRuntimeEnvReads(root);
    expect(reads.worker).toEqual(new Set(["WORKER_KEY"]));
    expect(reads.pages).toEqual(new Set(["PAGES_KEY"]));
    expect(reads.frontend).toEqual(new Set([
      "NEXT_PUBLIC_FLAG",
      "NEXT_PUBLIC_COMPUTED",
      "NEXT_PUBLIC_IDENTITY",
      "NEXT_PUBLIC_CONTINUED",
    ]));
  });
});

it("stops only after all requested documentation keys have source evidence", () => {
  withTempRepo("env-keys", { "a.ts": "env.FIRST_KEY", "b.ts": "process.env.SECOND_KEY" }, (root) => {
    const files = ["a.ts", "b.ts", "gone.ts"].map((name) => join(root, name));
    expect(collectSourceEnvKeys(files, ["FIRST_KEY", "SECOND_KEY"])).toEqual(new Set(["FIRST_KEY", "SECOND_KEY"]));
    expect(() => collectSourceEnvKeys(files, ["UNKNOWN_KEY"])).toThrow(/ENOENT/);
  });
});
