import { describe, expect, it } from "vitest";
import { makeNoopD1 } from "../noop-d1";

describe("makeNoopD1 helper", () => {
  it("provides an explicit no-op double that fails if a test touches D1", () => {
    const db = makeNoopD1();

    expect(() => db.prepare("SELECT * FROM optional_table")).toThrow(
      "makeNoopD1: unexpected D1 access through prepare()",
    );
  });
});
