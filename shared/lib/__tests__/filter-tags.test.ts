import { describe, expect, it } from "vitest";
import { gradeMatchesFilter } from "../filter-tags";

describe("gradeMatchesFilter", () => {
  it("returns false for undefined grade", () => {
    expect(gradeMatchesFilter(undefined, "grade-a")).toBe(false);
  });

  it("returns false for empty string grade", () => {
    expect(gradeMatchesFilter("", "grade-a")).toBe(false);
  });

  it("returns false for unrecognized grade string", () => {
    expect(gradeMatchesFilter("Z", "grade-a")).toBe(false);
  });

  it("returns false for a non-grade filter tag", () => {
    expect(gradeMatchesFilter("A", "usd-peg")).toBe(false);
  });

  // Each tag is checked at its boundary grade and at the next grade outside it.
  it.each([
    ["A-", "grade-a", true],
    ["B+", "grade-a", false],
    ["B", "grade-ge-b", true],
    ["B-", "grade-ge-b", false],
    ["C", "grade-ge-c", true],
    ["C-", "grade-ge-c", false],
    ["C+", "grade-ge-c-plus", true],
    ["C", "grade-ge-c-plus", false],
    ["C-", "grade-ge-c-minus", true],
    ["D", "grade-ge-c-minus", false],
    ["D", "grade-le-d", true],
    ["C-", "grade-le-d", false],
  ] as const)("matches %s against %s: %s", (grade, tag, expected) => {
    expect(gradeMatchesFilter(grade, tag)).toBe(expected);
  });
});
