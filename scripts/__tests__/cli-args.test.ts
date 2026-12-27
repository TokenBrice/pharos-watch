import { argv as processArgv } from "node:process";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi, expect as e } from "vitest";
import {
  CliUsageError,
  parseCliInteger,
  parseStrictCliArgs,
  runCliEntrypoint,
  runDirectCli,
} from "../lib/cli-args.mjs";
import {evaluateCliArgsPolicy as check,sourceUsesProcessArgv as uses} from "../ci/check-cli-args-policy.ts"

describe("strict operator CLI arguments", () => {
  it.each([
    [["--unknown"], "Unknown option"], [["unexpected"], "Unexpected argument"],
    [["--name"], "argument missing"], [["--name="], "--name requires a non-empty value"],
    [["--name", "one", "--name", "two"], "may only be specified once"],
  ] as const)("rejects unsafe input %j", (argv, message) => {
    expect(() => parseStrictCliArgs(argv, { options: { name: { type: "string" } } })).toThrow(message);
  });

  it("rejects declared option conflicts", () => {
    expect(() =>
      parseStrictCliArgs(["--check", "--dry-run"], {
        conflicts: [["check", "dry-run"]],
        options: {
          check: { type: "boolean" },
          "dry-run": { type: "boolean" },
        },
      }),
    ).toThrow("--check and --dry-run cannot be used together");
  });

  it("parses bounded integers without accepting numeric prefixes", () => {
    expect(parseCliInteger("12", { name: "--attempts", min: 1, max: 20 })).toBe(12);
    expect(() => parseCliInteger("12oops", { name: "--attempts", min: 1 })).toThrow(
      "--attempts must be an integer",
    );
    expect(() => parseCliInteger("0", { name: "--attempts", min: 1 })).toThrow(
      "--attempts must be between",
    );
  });

  it.each([
    ["file:///not-the-entrypoint.mjs", false],
    [pathToFileURL(processArgv[1]!).href, true],
  ] as const)("runs %s only if invoked directly", async (importMetaUrl, direct) => {
    const action = vi.fn();
    const previousExitCode = process.exitCode;
    try {
      expect(runDirectCli(importMetaUrl, action)).toBe(direct);
      await Promise.resolve();
      expect(action).toHaveBeenCalledTimes(direct ? 1 : 0);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it.each([
    { label: "success", action: async () => undefined, expectedExitCode: 0 },
    { label: "usage failure", action: async () => { throw new CliUsageError("bad option"); }, expectedExitCode: 2 },
    { label: "runtime failure", action: async () => { throw new Error("network down"); }, expectedExitCode: 1 },
  ])("maps $label to exit code $expectedExitCode", async ({ action, expectedExitCode, label }) => {
    const previousExitCode = process.exitCode;
    const stderr = { write: vi.fn() };
    try {
      process.exitCode = 0;
      await runCliEntrypoint(action, { label: "tool", usage: "Usage: tool", stderr });
      expect(process.exitCode, label).toBe(expectedExitCode);
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});

const path="scripts/operator.mjs",parserPath="scripts/parser.ts",entry={path,parserPath}
const unguarded='import { parseStrictCliArgs } from "./lib/cli-args.mjs"; const { values } = parseStrictCliArgs(process.argv);'
const parser=unguarded+'if (values.help) { console.log("Usage"); process.exit(0); }'
const missingHelp=`Strict parser ${path} must handle --help before running the action and exit successfully.`
const reason="Reports repository state without persistent mutation."
const bad=`Strict parser ${path} must import scripts/lib/cli-args.mjs and call parseStrictCliArgs().`
it.each([
['parseArgs()',true],['parseArgs({options:{}})',true],['parseArgs({args})',false],
['"process.argv"; // process.argv',false],['process.argv',true],
['globalThis.process.argv',true],['const {argv:a}=require("node:process")',true],['const {argv}=require("process")',true],
['process["argv"]',true],['\\u0070rocess.argv',true],['processArgs',false],
['import {argv} from "node:process"',true],['import {argv as args} from "process"',true],
['import * as proc from "node:process"; proc.argv',true],['import p from "process"; p["argv"]',true],
['import * as p from "process"; const {argv: args} = p',true],
['import {default as p} from "node:process"; p.argv',true],['import {type argv} from "process"',false],
['import {env as argv} from "process"',false],['import * as p from "process"; p.env',false],
])("argv discovery: %s → %s",(source,want)=>e(uses(source)).toBe(want))
it.each([
...["", "// if (values.help) return;", "if (values.help) log();", "if (values.help) process.exit(1);", "if (values.help) return write();"]
.map(tail=>[[],[],unguarded+tail,[missingHelp]] as const),
[[],[],parser,[]],
...["process.argv",`/* ${parser} */ process.argv;`,`const help = \`${parser}\`; process.argv;`]
.map(source=>[[],[],source,[bad]] as const),
[[],[{path,category:"operator",reason:"temporary"}],parser,[
`Invalid CLI exemption category for ${path}: operator`,`CLI exemption ${path} must have a specific audit reason.`,
]],
[[entry,entry],[{path,category:"build",reason}],parser,[
`Duplicate CLI parser override: ${path}`,`CLI path cannot be both strict and exempt: ${path}`,
]],
[[{path,parserPath:path}],[],parser,[`Invalid strict parser path for ${path}: ${path}`]],
[[entry],[],'import "./bridge"; process.argv;',[]],
[[entry],[],'// import "./parser.ts";\nprocess.argv;',[
`Strict CLI entrypoint ${path} does not import its declared parser ${parserPath}.`,
]],
] as const)("strict policy %#",(parserOverrides,exemptions,source,errors)=>{
const sources:Record<string,string>={[path]:source,[parserPath]:parser,
"scripts/bridge.mjs":'import "./operator.mjs"; export { parse } from "./parser.js";'}
e(check({policy:{parserOverrides,exemptions},discoveredPaths:[path],readSource:p=>{
if(!(p in sources)) throw Error("Missing source");return sources[p]
}}).errors).toEqual(errors)
})
it("rejects stale parser overrides and exemptions", () => {
  const policy = { parserOverrides: [entry], exemptions: [{ path: parserPath, category: "test", reason }] };
  expect(check({ discoveredPaths: [], policy, readSource: () => parser }).errors)
    .toEqual([path, parserPath].map(name => `Stale CLI policy entry no longer uses process.argv: ${name}`));
});
it("counts discovered strict readers and exemptions regardless of order",()=>{
const paths=["z","a"].map(n=>`scripts/${n}-operator.mjs`),exempt=["z","a"].map(n=>`scripts/ci/${n}-report.mjs`)
e(check({discoveredPaths:[...paths,...exempt],policy:{
parserOverrides:[],exemptions:exempt.map(path=>({path,category:"read-only",reason})),
},readSource:()=>parser})).toEqual({errors:[],counts:{discovered:4,strict:2,exempt:2}})
})

it("requires opt-in before registration and rejects contradictory plans", async () => {
  const { parseTelegramRegistrationArgs: parse } = await import("../maintenance/register-telegram");
  for (const args of [[], ["--dry-run"], ["--check"]]) expect(parse(args, {}).dryRun).toBe(true);
  expect(parse(["--execute"], {}).dryRun).toBe(false);
  expect(() => parse(["--execute", "--check"], {})).toThrow(CliUsageError);
});

it("rejects missing and orphan scripts and exemption growth", async () => {
  const { scriptCatalogErrors } = await import("../lib/script-catalog-manifest.mjs");
  expect(scriptCatalogErrors({ added: "" }, { removed: {} })).toEqual([
    "Missing script catalog entry: added", "Orphan script catalog entry: removed",
  ]);
  expect(scriptCatalogErrors({})).toContain("Orphan script catalog entry: agent:scripts");
  const exemptions = Array.from({ length: 57 }, (_, i) => ({ path: String(i), category: "test", reason }));
  expect(check({ discoveredPaths: exemptions.map(x => x.path), policy: { parserOverrides: [], exemptions }, readSource: () => "" }).errors)
    .toEqual([expect.stringContaining("ceiling")]);
});
