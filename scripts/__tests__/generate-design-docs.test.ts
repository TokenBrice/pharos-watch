import { expect, it } from "vitest";
import { renderDesignDoc } from "../maintenance/generate-design-docs";

it("projects scoped CSS into YAML and Markdown without changing authored sections", () => {
  const start = "<!-- GENERATED-START: design-tokens -->";
  const doc = `---\nname: Test\ntokens:\n---\nIntro\n${start}\n<!-- GENERATED-END: design-tokens -->\nOutro`;
  const render = (text: string) => renderDesignDoc(text, ":root { --p-color: #fff; }",
    ":root { --ink: var(--p-color); } /* --fake: red; */ .dark { --ink: light-dark(black, white); }");
  const output = render(doc);
  expect(output).toContain('"--p-color": "#fff"');
  expect(output).toContain('".dark":\n      "--ink": "light-dark(black, white)"');
  expect(output).toContain("| `--ink` | `var(--p-color)` |");
  expect(output).not.toContain("--fake");
  expect(render(output.replaceAll("#fff", "#000"))).toEqual(output);
  expect(output).toMatch(/Intro[\s\S]*Outro$/);
  expect(() => render(doc + start)).toThrow(/block/);
});
