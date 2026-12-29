import { expect, it } from "vitest";
import { checkArchitectureBoundaries } from "../ci/check-architecture-boundaries.ts";
import { withTempRepo } from "./helpers/test-state";

const adapter = "worker/src/cron/reserve-adapters";
const config = JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } });

it("isolates script globals from batched modules when resolving network names", () => {
  withTempRepo("architecture-bind", {
    "tsconfig.json": config,
    [`${adapter}/local.ts`]: "const fetch = () => 1; fetch();",
    [`${adapter}/remote.ts`]: "export const request = fetch;",
    [`${adapter}/shadow.ts`]: "export const fetch = () => 1;",
  }, (root) => {
    expect(checkArchitectureBoundaries(root, ["reserve-network"])).toEqual([
      `reserve-network: ${adapter}/remote.ts: network capability`,
    ]);
  });
});

it("reports syntax errors on authored edges without emitting JavaScript", () => {
  withTempRepo("architecture-authored", {
    "tsconfig.json": config,
    "worker/src/invalid.ts": "export const x = ;",
  }, (root) => {
    expect(checkArchitectureBoundaries(root, ["telegram-public-surface"])).toEqual([
      expect.stringMatching(/^telegram-public-surface: worker\/src\/invalid\.ts: /),
    ]);
  });
});
