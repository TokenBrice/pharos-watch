import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { checkWiring } from "../../ci/check-review-registry-wiring";

const root = mkdtempSync(join(tmpdir(), "continuity-"));
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

it("rejects unwired declarations and invalid owners, ignoring type-only fields", () => {
  for (const path of ["shared", "worker/src", ".agents/skills/example"]) mkdirSync(join(root, path), { recursive: true });
  writeFileSync(join(root, "shared/a.ts"), "interface T { expiresAt: string }; export const REVIEWS = [{reviewBy:'2027-01-01'}]");
  writeFileSync(join(root, "worker/src/b.json"), '[{"nextReviewAt":"2027-02-01"}]');
  const registries = [{ registry: "Alpha (REVIEWS)", ownerSkill: "example", source: "worker/src/b.json" }];
  expect(checkWiring(root, [], "").errors).toHaveLength(2);
  const digest = 'import { REVIEWS } from "../../shared/a.ts"\nimport { ONE_SHOT_BACKFILL_RETENTION } from "../lib/one-shot-backfill-retention.mts"\n';
  expect(checkWiring(root, registries, digest).errors[0]).toContain("ownerSkill");
  writeFileSync(join(root, ".agents/skills/example/SKILL.md"), "Example");
  expect(checkWiring(root, registries, digest).errors).toEqual([]);
});
