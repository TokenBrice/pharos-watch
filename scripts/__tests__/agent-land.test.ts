import{execFileSync,spawnSync} from "node:child_process"
import{chmodSync,cpSync,mkdirSync,readFileSync as r,readlinkSync,renameSync,rmSync,statSync,symlinkSync,utimesSync,writeFileSync as put} from "node:fs"
import{join as j,resolve} from "node:path"
import{afterAll,afterEach,beforeAll,expect as e,it,vi} from "vitest"
import{buildLandingPlan as plan,parseAgentLandArgs as parse,runAgentLand as run} from "../maintenance/agent-land"
import{createTempRepoTracker,withTempRepo} from "./helpers/test-state"

vi.mock("node:child_process",async load=>{
const cp=await load<typeof import("node:child_process")>()
return{...cp,spawnSync:vi.fn(cp.spawnSync)}
})
vi.mock("node:fs",async load=>{
const fs=await load<typeof import("node:fs")>()
return{...fs,readFileSync:vi.fn(fs.readFileSync)}
})
const child=vi.mocked(spawnSync),real=child.getMockImplementation()!
const read=vi.mocked(r).getMockImplementation()!
afterEach(()=>{vi.resetAllMocks();vi.unstubAllEnvs();})
const base="a\nb\nc\nd\ne\nf\n",lane=base.replace("a","l"),late="safety-score-v9-evaluation-build"
const cache="tsconfig.typecheck.tsbuildinfo",focused="focused checks",node=process.execPath
const empty:ReturnType<typeof plan>["review"]["artifacts"]={
ids:[],checkIds:[],outputs:[],generate:[],check:[],pending:[],validatorOutputs:["v"],
}
const git=(cwd:string,...args:string[])=>execFileSync("git",["-c","core.hooksPath=/dev/null","-c","diff.autoRefreshIndex=false",...args],
{cwd,encoding:"utf8",env:{...process.env,GIT_OPTIONAL_LOCKS:"0"}})
const identity=["-c","user.name=F","-c","user.email=f@x","-c","commit.gpgSign=false"]
const planIds=[[],[late],["leaf",late],["live"]]
const fixtureBranch=(ids:string[])=>`fixture-${planIds.findIndex(row=>row.join()===ids.join())}`
const stores=createTempRepoTracker("land-objects"),tpls=new Map<string,string>()
let objectStore:string
let sharedReject:ReturnType<typeof setup>,sharedRejectRoot:string,sharedRejectReview:string
let sharedRejectMode:number
beforeAll(()=>{
objectStore=j(stores.makeRoot(),"objects.git")
withTempRepo("land-seed",{a:base,del:"old","module/index.ts":"old",".gitignore":"node_modules\ni\nv\n.cache/\n*.tsbuildinfo\n",
"scripts/lib/automation-registry.mjs":`export const selectGeneratedArtifacts=({only})=>{if(!only.length)throw Error('all');return (only.includes('leaf')?['dep',...only]:only).map(id=>({id,bootstrap:id!=='live',checkable:id!=='dep',outputPaths:[id+'.out']}))};`,
"scripts/maintenance/run-generated-artifacts.ts":"export const buildGeneratedArtifactExecutionPhases=o=>[o];",
},root=>{
const selector=j(root,"scripts/ci/select-generated-artifacts.mts")
mkdirSync(j(root,"scripts/ci"))
put(j(root,"bin"),Buffer.of(0,255))
git(root,"init","-qb","seed")
for(const [index,ids] of planIds.entries()){
put(selector,`export const selectChangedGeneratedArtifactIds=p=>p.join()==='a'?${JSON.stringify(ids)}:[];`)
git(root,"add",".")
git(root,...identity,"commit","-qm","f",...(index===0?[]:["--amend"]))
git(root,"branch",fixtureBranch(ids))
}
git(root,"clone","-q","--bare",root,objectStore)
})
})
afterAll(stores.cleanup)
function template(ids:string[]){
const branch=fixtureBranch(ids),cached=tpls.get(branch)
if(cached) return cached
const root=stores.makeRoot(),t=j(root,"t"),l=j(root,"l")
git(root,"clone","-q","--shared","--single-branch","--branch",branch,...identity,objectStore,t)
git(t,"worktree","add","--detach",l,"HEAD")
for(const cwd of [t,l]) git(cwd,"update-index","--refresh")
put(j(t,"v"),"same")
symlinkSync(resolve("node_modules"),j(t,"node_modules"))
put(j(l,"a"),lane)
tpls.set(branch,root)
return root
}
beforeAll(()=>{
sharedRejectRoot=stores.makeRoot()
put(j(sharedRejectRoot,"msg"),"x\n")
sharedReject=setup(sharedRejectRoot,[])
sharedRejectReview=JSON.stringify(plan(parse(sharedReject.av),sharedReject.rt).review)
put(sharedReject.av[5],sharedRejectReview)
sharedRejectMode=statSync(j(sharedReject.l,"a")).mode&0o777
})
function repo(run:(f:ReturnType<typeof setup>)=>void,ids:string[]=[]){
withTempRepo("land",{msg:"x\n"},root=>run(setup(root,ids)))
}
function setup(root:string,ids:string[]){
const t=j(root,"t"),l=j(root,"l"),msg=j(root,"msg")
cpSync(template(ids),root,{recursive:true,verbatimSymlinks:true})
put(j(l,".git"),`gitdir: ${j(t,".git","worktrees","l")}\n`)
put(j(t,".git","worktrees","l","gitdir"),`${j(l,".git")}\n`)
const commit=(c=t)=>{git(c,"add",".");git(c,"commit","-qm","f");}
const av=["--lane",l,"--target",t,"--review",j(root,"review"),"--message-file",msg]
const w=(name:string,text:string|Buffer,cwd=l)=>put(j(cwd,name),text)
const rt={planArtifacts:(_r?:string,_p?:string[])=>empty,runCommand:vi.fn(),log:vi.fn()}
const save=()=>{const p=plan(parse(av),rt);put(av[5],JSON.stringify(p.review));return p.review.paths;}
const fastSave=()=>{const rev=JSON.parse(sharedRejectReview.replaceAll(sharedRejectRoot,root));rev.artifacts=rt.planArtifacts(t,rev.paths);put(av[5],JSON.stringify(rev));return rev.paths;}
const apply=()=>run([...av,"--apply"],rt)
const index=(cwd:string)=>cwd===l?j(t,".git","worktrees","l","index"):j(cwd,".git","index")
const sha=(c=t)=>git(c,"rev-parse","HEAD")
const snap=()=>[av[1],av[3]].map(c=>[sha(c),r(index(c)),git(c,"diff","--binary","HEAD"),
git(c,"ls-files","-o","--exclude-standard","-z").split("\0").filter(Boolean).map(p=>[p,r(j(c,p))])])
return{t,l,msg,git,av,w,rt,save,fastSave,apply,index,sha,commit,snap}
}
it.each([false,true,"i","fd","df","fl",cache,"cold","worker","shim"])("land %s",g=>repo(f=>{
const o=g==="i"?"i" :"out"
if(g) f.rt.planArtifacts=()=>({...empty,ids:["f"],outputs:[o]})
f.rt.runCommand.mockImplementation(c=>{
if(c.stage==="generation") f.w(o,"ok",f.t)
if(c.stage==="generation"&&g==="shim"){
const bin=j(f.t,"node_modules/.bin"),p=j(bin,"git")
rmSync(j(f.t,"node_modules"));mkdirSync(bin,{recursive:true});put(p,"#!/bin/sh\nexit 91\n");chmodSync(p,0o755)
vi.stubEnv("PATH",bin+":"+process.env.PATH)
}
if(c.stage!==focused) return
if(g===cache) f.w(cache,"x",f.t)
if(g==="cold"){f.w("tmp",r(j(f.t,"v")),f.t);renameSync(j(f.t,"tmp"),j(f.t,"v"));}
if(g==="worker") for(const role of ["public","heavy"]){const p=j(f.t,`.cache/release-check/worker-bundle-${role}`);mkdirSync(p,{recursive:true});put(j(p,"a"),"x");}
})
f.w("a",base.replace("f","t"),f.t);f.commit()
f.w(":(glob)*",Buffer.from([0,255]));f.w("exe","old");chmodSync(j(f.l,"exe"),0o755)
symlinkSync("/outside/missing",j(f.l,"link"));rmSync(j(f.l,"del"))
symlinkSync(f.t,j(f.l,"d l"))
if(g==="fl") symlinkSync("a",j(f.l,"del"))
if(g==="fd"){mkdirSync(j(f.l,"del"));f.w("del/index.ts","n");}
if(g==="df"){rmSync(j(f.l,"module"),{recursive:true});f.w("module","n");}
for(const c of [f.l,f.t]) utimesSync(j(c,"bin"),1,1)
const index=f.index(f.l),old=r(index)
const p=run(f.av,f.rt) as ReturnType<typeof plan>;e(r(index)).toEqual(old);e(f.rt.runCommand).not.toHaveBeenCalled()
put(f.av[5],JSON.stringify(p.review));const ps=p.review.paths;f.apply();vi.unstubAllEnvs()
e(f.rt.runCommand).toHaveBeenCalledWith({stage:focused,executable:"npm",cwd:f.t,args:["run","check:focused","--",
...[...ps,...(g?[o] :[])].sort().flatMap(p=>["--file",p])]})
e(r(j(f.t,"a"),"utf8")).toBe(lane.replace("f","t"))
e(f.git(f.t,"status","--porcelain")).toBe("")
e(f.git(f.t,"ls-tree","HEAD")).toMatch(/100755.*exe[\s\S]*120000.*link/)
e(r(j(f.t,":(glob)*"))).toEqual(Buffer.from([0,255]))
e(readlinkSync(j(f.t,"d l"))).toBe(f.t)
if(g==="fl") e(readlinkSync(j(f.t,"del"))).toBe("a")
if(g==="fd") e(r(j(f.t,"del/index.ts"),"utf8")).toBe("n")
if(g==="df") e(r(j(f.t,"module"),"utf8")).toBe("n")
}))
const fastReject=new Set(["content","path","mode","message","same","dirty","untracked",
...["MERGE_HEAD","CHERRY_PICK_HEAD","rebase-merge","rebase-apply"].flatMap(m=>["l:"+m,"t:"+m])])
it.each(["content","path","mode","message","head","branch","remote","detach","index","lane-index","same","other","ahead","empty","dirty","untracked",
...["MERGE_HEAD","CHERRY_PICK_HEAD","rebase-merge","rebase-apply"].flatMap(m=>["l:"+m,"t:"+m])])("reject %s",k=>{
const check=(f:ReturnType<typeof setup>,shared:boolean)=>{
let undo:(()=>void)|undefined
try{
if(!shared){
if(k==="remote") f.git(f.t,"checkout","-qb","origin/main")
if(k==="empty") f.git(f.t,"config","diff.autoRefreshIndex","true")
// Only these two cases change repository identity before review.
if(k==="remote"||k==="empty") f.save();else f.fastSave()
}
if(k==="remote"){
const ref="refs/remotes/origin/main"
f.git(f.t,"update-ref",ref,"HEAD")
f.git(f.t,"symbolic-ref","HEAD",ref)
}
if(k==="content"){f.w("a","n");undo=()=>f.w("a",lane)}
if(k==="path"){f.w("extra","n");undo=()=>rmSync(j(f.l,"extra"))}
if(k==="mode"){chmodSync(j(f.l,"a"),0o755);undo=()=>chmodSync(j(f.l,"a"),sharedRejectMode)}
if(k==="message"){put(f.msg,"y\n");undo=()=>put(f.msg,"x\n")}
if(k==="head") f.git(f.t,"commit","--allow-empty","-qm","moved")
if(k==="branch"||k==="detach") f.git(f.t,"checkout",...(k==="branch"?["-qb","other"]:["--detach"]))
if(k.endsWith("index")){
const cwd=k==="index"?f.t :f.l
f.w("a","s",cwd);f.git(cwd,"add","a");f.w("a",cwd===f.t?base :lane,cwd)
}
if(k==="same"){f.av[3]=f.l;undo=()=>{f.av[3]=f.t}}
if(k==="other"){const p=j(f.t,"..","o");f.git(f.t,"clone","-q",f.t,p);f.av[3]=p;}
if(k==="ahead"){f.commit(f.l);f.w("a","n");}
if(k==="empty"){
f.w("a",base);for(const cwd of [f.l,f.t]) utimesSync(j(cwd,"a"),1,1)
vi.stubEnv("GIT_OPTIONAL_LOCKS","1")
}
if(k==="dirty"){f.w("a","x",f.t);undo=()=>f.w("a",base,f.t)}
if(k==="untracked"){f.w("u","x",f.t);undo=()=>rmSync(j(f.t,"u"))}
if(k.includes(":")){const [x,m]=k.split(":"),p=j(f.index(x==="l"?f.l :f.t),"..",m);if(m.startsWith("rebase")) mkdirSync(p);else put(p,f.sha());undo=()=>rmSync(p,{recursive:true})}
const old=f.snap(),why=k.endsWith("index")?"git diff" :k==="same"||k==="other"?"Require distinct" :k==="ahead"?"git merge-base"
:k==="remote"?"Expected local branch":k==="empty"?"Empty lane" :k.includes(":")?"In-progress" :k==="dirty"||k==="untracked"?"Target must be clean" :"Review"
e(f.apply).toThrow(why);e(f.rt.runCommand).not.toHaveBeenCalled();e(f.snap()).toEqual(old)
e(child.mock.calls.every(([, ,opts])=>opts?.env?.GIT_OPTIONAL_LOCKS==="0")).toBe(true)
}finally{if(shared) undo?.()}
}
if(fastReject.has(k)) check(sharedReject,true)
else repo(f=>check(f,false))
})
it("conflict",()=>repo(f=>{
f.w("a","t\n",f.t);f.commit()
f.save();e(f.apply).toThrow(/cherry-pick/)
e(f.git(f.t,"show",":2:a")).toBe("t\n")
e(f.git(f.t,"show",":3:a")).toBe(lane)
}))
it.each<string[]>(planIds)("plan %j",(...ids)=>repo(f=>{
const build=()=>plan(parse(f.av))
if(ids.includes("live")) e(build).toThrow(/Not offline bootstrap-safe: live/)
else{
const full=ids.includes("leaf"),only=full?["dep","leaf"] :[],check=full?["leaf"] :[]
const p=build(),runner=["--import","tsx","scripts/maintenance/run-generated-artifacts.ts"]
const cmd=(stage:string,executable:string,args:string[])=>({stage,executable,args,cwd:f.t})
e(p.review.artifacts).toEqual({ids:only,checkIds:check,outputs:only.map(id=>`${id}.out`),
generate:full?[{bootstrap:true,only}] :[],check:full?[{check:true,integrityOnly:true,only:check}] :[],pending:[late],validatorOutputs:["stablecoin-client-registry.out"]})
e(p.commands).toEqual([
...(full?[cmd("generation",node,[...runner,"--bootstrap","--only=dep,leaf"]),
cmd("artifact checks",node,[...runner,"--check","--integrity-only","--only=leaf"])] :[]),
cmd(focused,"npm",["run","check:focused","--","--file","a"]),cmd("unused code","npm",["run","check:unused-code"]),
])
}
},ids))
it.each([
["generation",node,0,7,null],["artifact checks",node,1,7,null],
[focused,"npm",0,7,null],["unused code","npm",1,7,null],
[focused,"npm",0,0,"SIGTERM"],[focused,"npm",0,0,null],["git diff","git",0,1,null],
] as const)("child %s/%s/%s/%s/%s",(stage,cmd,skip,status,signal)=>repo(f=>{
if(cmd===node) f.rt.planArtifacts=()=>({...empty,ids:["f"],checkIds:["f"]})
if(cmd==="git") f.w("extra","n")
if(cmd==="git") f.save();else f.fastSave()
const sha=f.sha()
child.mockImplementation((exe,args,opts)=>exe.endsWith("/git")&&!(cmd==="git"&&args?.includes("--no-index"))?real(exe,args,opts)
:{pid:0,output:[],stdout:Buffer.alloc(0),stderr:Buffer.from("x"),status:skip-- > 0?0 :status,
signal,error:status===0&&!signal?Error() :undefined})
e(()=>run([...f.av,"--apply"],{planArtifacts:f.rt.planArtifacts,log:f.rt.log}))
.toThrow(`${stage}: ${cmd} failed (status ${status}, signal ${signal ?? "none"})`)
e(f.sha()).toBe(sha)
}))
it.each(["head","branch","detach","async","filter","attrs","gen-branch","gen-source","gen-mode","gen-delete","index","source","outputs","message","review","output","plan","ignored-write","ignored-validator","v"])("retains %s",k=>repo(f=>{
const attr=j(f.t,"..","attrs")
if(k==="attrs"){put(attr,"");f.git(f.t,"config","core.attributesFile",attr)}
let n=0;const gen=k.startsWith("gen-"),scope=gen||["async","filter","attrs","output","plan","ignored-write"].includes(k)
if(k==="plan"){f.w("a",base.replace("f","t"),f.t);f.commit()}
f.rt.planArtifacts=(root=f.t)=>({...empty,ids:["f"],outputs:gen?[]:[k==="plan"&&r(j(root,"a"),"utf8")===lane.replace("f","t")?"other" :k.startsWith("ignored")?"out" :"i"]})
const path=k==="index"?f.index(f.t) :k==="message"?f.msg :k==="review"?f.av[5] :j(f.t,k==="v"?"v" :k==="outputs"||k==="ignored-validator"?"i" :"a")
const state=()=>k==="head"?f.sha() :r(path)
let kept:ReturnType<typeof state>
f.rt.runCommand.mockImplementation(c=>{
if(c.stage==="generation"){
if(k==="attrs") put(attr,"a text")
if(k==="async") vi.mocked(r).mockImplementation((p,o)=>{if(p===j(f.t,"i")&&!n++) f.w("a","evil",f.t);return read(p,o)})
if(k==="filter"){
put(j(f.t,".git/info/attributes"),"a filter=evil")
f.git(f.t,"config","filter.evil.clean","sed s/l/L/g")
}
if(k==="gen-branch") f.git(f.t,"checkout","-qb","other")
else if(k==="gen-mode") chmodSync(path,0o755)
else if(k==="gen-delete") rmSync(path)
else f.w(gen?"a":k==="output"?"rogue" :k==="ignored-write"?cache :k==="ignored-validator"?"out" :"i","ok",f.t)
}
if(c.stage !== focused||scope) return
if(k==="head") f.commit()
else if(k==="branch"||k==="detach") f.git(f.t,"checkout",...(k==="branch"?["-qb","other"]:["--detach"]))
else if(k==="index") f.git(f.t,"update-index","--chmod=+x","a")
else put(path,k==="review"?"{}" :"mutated")
kept=state()
})
if(k==="ignored-write") f.w(cache,"old",f.t)
if(k==="attrs"||k==="plan"||k==="ignored-write") f.save();else f.fastSave()
const sha=f.sha()
e(f.apply).toThrow(["gen-branch","filter","attrs"].includes(k)?"Target identity after generation":gen?"Reviewed source after generation":k==="plan"?"Combined artifact ownership" :k==="output"||k==="ignored-write"?"Undeclared output write" :k==="v"?"Validator artifact content" :undefined)
if(scope) e(f.rt.runCommand).toHaveBeenCalledTimes(k==="plan"?0 :1)
if(k==="async") e(n).toBeGreaterThan(0)
if(kept! !== undefined) e(state()).toEqual(kept!)
e(f.sha()).toBe(k==="head"?kept! :sha)
}))
