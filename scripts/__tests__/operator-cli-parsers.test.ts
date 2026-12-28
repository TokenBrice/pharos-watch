import {join} from "node:path"
import fs from "node:fs"
import cp from "node:child_process"
import {syncBuiltinESMExports as sync} from "node:module"
import {afterEach,expect as e,it,vi,type MockInstance} from "vitest"
import {withTempRepo} from "./helpers/test-state"
import pkg from "../../package.json"

import {parseFreezeStablecoinArgs as freeze} from "../maintenance/freeze-stablecoin"
import {parseD1InsightsArgs as d1} from "../maintenance/capture-d1-insights.mjs"
import {parseAgentWorktreeArgs as worktree,runAgentWorktree as runTree} from "../maintenance/agent-worktree"
import { buildPagesReleaseMarker, run as wait } from "../maintenance/wait-pages-release-marker.ts";

const args=(line:string)=>line?line.split(" "):[]
const boot="--path lane --base HEAD"
const invalid=(line:string,flag:string,other:string)=>["",flag,...args(line).flatMap((_,i,av)=>i%2?[]:[[...av.slice(0,i),...av.slice(i+2)].join(" ")]),
...["--unknown","extra",`${flag} ${other}`].map(extra=>`${line} ${extra}`)]
afterEach(()=>{vi.unstubAllEnvs();vi.restoreAllMocks();sync();})

it.each(["-h","--help"])("runner help %s",(flag)=>{
const out=vi.fn(),spies=[vi.spyOn(cp,"spawnSync"),...([
"exists","lstat","readdir","readFile","readlink","realpath",
"close","mkdir","mkdtemp","open","write",
] as const).map(name=>vi.spyOn(fs,`${name}Sync`))]
for(const spy of spies as MockInstance[]) spy.mockImplementation(()=>{throw Error("Unexpected I/O");})
sync();e(runTree([flag],{output:out})).toBeUndefined()
e(out).toHaveBeenCalledWith(e.stringMatching(/^(Usage: )?agent:worktree /))
for(const spy of spies) e(spy).not.toHaveBeenCalled()
})
it.each([
["worktree","scripts/maintenance/agent-worktree.ts"],
] as const)("agent command %s",(name,path)=>e(pkg.scripts[`agent:${name}`]).toBe(`node --import tsx ${path}`))

it.each([
[worktree,boot,{path:"lane",base:"HEAD",apply:false,help:false}],
...["-h","--help"].map(flag=>[worktree,flag,{help:true}] as const),
[d1,"",{database:"stablecoin-db",config:"worker/wrangler.toml",limit:50,periods:[],sortBy:[],output:null,dryRun:false}],
[d1,"--period=7d --period 30d --sort-by=reads --sort-by time --dry-run",{periods:["7d","30d"],sortBy:["reads","time"],dryRun:true}],
] as const)("accepts %s %s",(parse,av,want)=>e(parse(args(av))).toMatchObject(want))
it.each([
[worktree,invalid(boot,"--path","other")],
[d1,["--unknown","--database","--limit=2x","--limit=0","--database=one --database=two","extra",
..."database config limit period sort-by output".split(" ").flatMap(f=>[`--${f} --dry-run`,`--${f}=--dry-run`])]],
])("rejects %s usage",(parse,rows)=>{
for(const av of rows) e(()=>parse(args(av))).toThrow(e.objectContaining({exitCode:2}))
})
it("freeze targets",()=>{
e(freeze(args("--dry-run usdc-circle"))).toEqual({coinId:"usdc-circle",dryRun:true,help:false})
for(const av of ["","one two"]) e(()=>freeze(args(av))).toThrow("exactly one <coinId>")
e(()=>freeze(args("--coin usdc-circle"))).toThrow("Unknown option")
})
it("cache-busted marker retry",()=>withTempRepo("release-marker",{"m.json":'{"commit":"target"}'},async dir=>{
const commits=["old","target"],fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async input=>{
e(new URL(String(input)).searchParams.get("expected")).toBe("target");return Response.json({commit:commits.shift()})
})
await wait(["--url","https://one.test/m.json","--marker",join(dir,"m.json"),"--attempts","2","--delay-ms","0"])
e(fetch).toHaveBeenCalledTimes(2)
}))
it("rejects older same-SHA runId/runAttempt until exact marker is live and serializes strict boolean refreshComplete",()=>withTempRepo("release-marker-run",{
"m.json":'{"commit":"target","runId":"200","runAttempt":"2"}',
"ok-refresh.json":'{"digests":{"ok":true},"depegEvents":{"ok":true},"publicDatasets":{"ok":true}}',
"bad-refresh.json":'{"digests":{"ok":"false"},"depegEvents":{"ok":true},"publicDatasets":{"ok":true}}',
"dataset.ts":'export const PUBLIC_DATASET_CURRENT_DATE = "2026-12-27";\n',
"digests.json":'[{"date":"2026-12-28","digestType":"daily"},{"date":"2026-12-28-weekly","digestType":"weekly"}]',
},async dir=>{
const responses=[{commit:"target",runId:"199",runAttempt:"1"},{commit:"target",runId:"200",runAttempt:"1"},{commit:"target",runId:"200",runAttempt:"2"}]
const fetch=vi.spyOn(globalThis,"fetch").mockImplementation(async()=>Response.json(responses.shift()))
await wait(["--url","https://one.test/m.json","--marker",join(dir,"m.json"),"--attempts","3","--delay-ms","0"])
e(fetch).toHaveBeenCalledTimes(3)
const okMarker=buildPagesReleaseMarker({
commit:"target",runId:"200",runAttempt:"2",refreshedAt:"2026-12-28T08:50:00Z",
refreshResultPath:join(dir,"ok-refresh.json"),datasetModulePath:join(dir,"dataset.ts"),digestsPath:join(dir,"digests.json"),
})
e(okMarker).toMatchObject({
commit:"target",runId:"200",runAttempt:"2",refreshedAt:"2026-12-28T08:50:00Z",
refreshComplete:true,datasetEditionDate:"2026-12-27",latestDailyDigestDate:"2026-12-28",latestWeeklyDigestDate:"2026-12-28-weekly",
})
const badMarker=buildPagesReleaseMarker({
commit:"target",runId:"200",runAttempt:"2",
refreshResultPath:join(dir,"bad-refresh.json"),datasetModulePath:join(dir,"dataset.ts"),digestsPath:join(dir,"digests.json"),
})
e(badMarker.refreshComplete).toBe(false)
}))
