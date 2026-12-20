import { expect, it } from "vitest";
import { corpusViolations, measureCorpus } from "../ci/check-doc-corpus-budget";
import { routeViolations } from "../ci/check-route-context-budgets";
import { withTempRepo } from "./helpers/test-state";

it("locks UTF-8 bytes, duplicate H2s and long lines at their exact boundaries", () => {
  const text = "## A\n" + "é".repeat(10237) + "\n## A\n~~~\n## fake\n~~~\n";
  withTempRepo("doc-budget", { "docs/nested/a.md": text + "x".repeat(51200 - Buffer.byteLength(text)) }, (root) => {
    const current = measureCorpus(root);
    expect(current).toEqual({ totalBytes: 51200, largeFiles: { "docs/nested/a.md": 51200 },
      largeSections: { "docs/nested/a.md#a-1": 30720 }, longLines: { "docs/nested/a.md": 2 } });
    expect(corpusViolations(current, { totalBytes: 51199, largeFiles: {}, largeSections: {}, longLines: {} })
      .map(({ rule }) => rule)).toEqual(["totalBytes", "largeFiles", "largeSections", "longLines"]);
  });
});

it("blocks new overruns, growth above 2 KiB and edits that buy headroom", () => {
  const check = (bytes: number, lock: Record<string, number>, base = lock) =>
    routeViolations([{ file: "a", key: "k", bytes, ceiling: 10000 }], lock, base).map(({ rule }) => rule);
  expect(check(8000, { k: 8001 }, {})).toEqual(["route-lock"]);
  expect(check(10001, { k: 10000 })).toEqual(["class-ceiling"]);
  expect(check(13048, { k: 11000 })).toEqual([]);
  expect(check(13049, { k: 11000 })).toEqual(["route-growth"]);
  expect(check(13049, { k: 13049 }, { k: 11000 })).toContain("route-lock");
});
