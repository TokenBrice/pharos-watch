import { readFileSync } from "node:fs";
import { EDITORIAL_POLICY, editorialRegister, scanEditorialText, severityFor, type EditorialFinding } from "@shared/lib/editorial-style";
import { assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const USAGE = `Usage:
  npm run editorial:prompt -- --register <id> [--json]
  npm run editorial:scan -- --register <id> --file <path> [--field <name>] [--json]
Scan plain text, Markdown or each JSON string value. --field labels the text or JSON root.
Registers: ${EDITORIAL_POLICY.registers.map(({ id }) => id).join(", ")} (ai-summary aliases coin-summary).`;

export function compactEditorialPrompt(id: string) {
  const register = editorialRegister(id);
  const active = (severity: "hard" | "advisory") => EDITORIAL_POLICY.rules
    .filter((rule) => severityFor(rule, id) === severity)
    .map((rule) => rule.id);
  return {
    register: id,
    prompt: `${EDITORIAL_POLICY.oneLineDirective}\n${register.label}. ${register.promptLine}`,
    hard: active("hard"),
    advisory: active("advisory"),
  };
}

function scanValues(value: unknown, register: string, field?: string): EditorialFinding[] {
  if (typeof value === "string") return scanEditorialText(value, { register, field });
  if (Array.isArray(value)) return value.flatMap((item, i) => scanValues(item, register, `${field ?? ""}[${i}]`));
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) =>
    scanValues(item, register, field ? `${field}.${key}` : key));
}

export function runEditorialCli(argv: readonly string[] = process.argv.slice(2)): number {
  const { values, positionals } = parseStrictCliArgs(argv, {
    allowPositionals: true,
    options: { register: { type: "string" }, file: { type: "string" }, field: { type: "string" }, json: { type: "boolean" } },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return 0;
  const [command] = positionals;
  assertCliUsage(positionals.length === 1 && (command === "prompt" || command === "scan"), "Expected prompt or scan");
  const requested = requireCliString(values.register, "--register");
  const register = requested === "ai-summary" ? "coin-summary" : requested;
  assertCliUsage(EDITORIAL_POLICY.registers.some(({ id }) => id === register), `Unknown register "${requested}"`);
  if (command === "prompt") {
    assertCliUsage(!values.file && !values.field, "--file and --field require scan");
    const result = compactEditorialPrompt(register);
    console.log(values.json ? JSON.stringify(result) : [
      result.prompt, `Hard: ${result.hard.join(", ")}`, `Advisory: ${result.advisory.join(", ")}`,
    ].join("\n"));
    return 0;
  }

  const file = requireCliString(values.file, "--file");
  let content: unknown;
  try {
    const source = readFileSync(file, "utf8");
    content = /\.json$/i.test(file) ? JSON.parse(source) : source;
  } catch (error) {
    if (!values.json) throw error;
    console.log(JSON.stringify({ file, register, error: String(error) }));
    return 1;
  }
  const findings = scanValues(content, register, typeof values.field === "string" ? values.field : undefined);
  const hard = findings.filter(({ severity }) => severity === "hard").length;
  const advisory = findings.length - hard;
  if (values.json) {
    console.log(JSON.stringify({ file, register, hard, advisory, findings }));
  } else {
    for (const item of findings) {
      console.log(`${file}:${item.field ?? "text"}:${item.index} ${item.severity} [${item.ruleId}] ${item.excerpt} — ${item.promptLabel}`);
    }
    console.log(`${hard} hard, ${advisory} advisory`);
  }
  return hard ? 1 : 0;
}

runDirectCli(import.meta.url, () => {
  process.exitCode = runEditorialCli();
}, { label: "editorial", usage: USAGE });
