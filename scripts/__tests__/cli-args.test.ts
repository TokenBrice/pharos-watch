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
import {CLI_ARGV_POLICY} from "../lib/cli-argv-policy.mjs"
import { verifyOfflineValidationClis } from "./helpers/offline-validation";

describe("strict operator CLI arguments", () => {
  it.each([
    { argv: ["--unknown"], message: "Unknown option" },
    { argv: ["--name"], message: "argument missing" },
    { argv: ["--name", "one", "--name", "two"], message: "may only be specified once" },
    { argv: ["unexpected"], message: "Unexpected argument" },
  ])("rejects unsafe input: $message", ({ argv, message }) => {
    expect(() =>
      parseStrictCliArgs(argv, { options: { name: { type: "string" } } }),
    ).toThrow(message);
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

  it("rejects empty inline string values", () => {
    expect(() =>
      parseStrictCliArgs(["--name="], { options: { name: { type: "string" } } }),
    ).toThrow("--name requires a non-empty value");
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
    { label: "imported invocation", importMetaUrl: "file:///not-the-entrypoint.mjs", direct: false },
    {
      label: "direct invocation",
      importMetaUrl: pathToFileURL(processArgv[1]!).href,
      direct: true,
    },
  ])("only runs a $label", async ({ importMetaUrl, direct }) => {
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

const path="scripts/operator.mjs",parserPath="scripts/parser.ts",entry={path,parserPath:path}
const parser='import { parseStrictCliArgs } from "./lib/cli-args.mjs"; parseStrictCliArgs(process.argv);'
const reason="Reports repository state without persistent mutation."
const bad=`Strict parser ${path} must import scripts/lib/cli-args.mjs and call parseStrictCliArgs().`
it.each(["land","worktree"])("strict agent %s",name=>{
const path=`scripts/maintenance/agent-${name}.ts`
e(CLI_ARGV_POLICY.strict.filter(entry=>entry.path===path)).toEqual([{path,parserPath:path}])
})
it.each([
['"process.argv"; // process.argv',false],['process.argv',true],
['process["argv"]',true],['\\u0070rocess.argv',true],['processArgs',false],
])("argv discovery: %s → %s",(source,want)=>e(uses(source)).toBe(want))
it.each([
[[],[],parser,[`Unclassified process.argv entrypoint: ${path}`]],
...["process.argv",`/* ${parser} */ process.argv;`,`const help = \`${parser}\`; process.argv;`]
.map(source=>[[entry],[],source,[bad]] as const),
[[],[{path,category:"operator",reason:"temporary"}],parser,[
`Invalid CLI exemption category for ${path}: operator`,`CLI exemption ${path} must have a specific audit reason.`,
]],
[[entry,entry],[{path,category:"build",reason}],parser,[
`Duplicate strict CLI policy entry: ${path}`,`CLI path cannot be both strict and exempt: ${path}`,
]],
[[entry],[],parser,[]],[[{path,parserPath}],[],'import "./bridge"; process.argv;',[]],
[[{path,parserPath}],[],'// import "./parser.ts";\nprocess.argv;',[
`Strict CLI entrypoint ${path} does not import its declared parser ${parserPath}.`,
]],
] as const)("strict policy %#",(strict,exemptions,source,errors)=>{
const sources:Record<string,string>={[path]:source,[parserPath]:parser,
"scripts/bridge.mjs":'import "./operator.mjs"; export { parse } from "./parser.js";'}
e(check({policy:{strict,exemptions},discoveredPaths:[path],readSource:p=>{
if(!(p in sources)) throw Error("Missing source");return sources[p]
}}).errors).toEqual(errors)
})
it("unsorted strict/exempt",()=>{
const paths=["z","a"].map(n=>`scripts/${n}-operator.mjs`),exempt=["z","a"].map(n=>`scripts/ci/${n}-report.mjs`)
e(check({discoveredPaths:[...paths,...exempt],policy:{
strict:paths.map(path=>({path,parserPath:path})),exemptions:exempt.map(path=>({path,category:"read-only",reason})),
},readSource:()=>parser})).toEqual({errors:[],counts:{discovered:4,strict:2,exempt:2}})
})
it("offline validation CLIs", verifyOfflineValidationClis)
