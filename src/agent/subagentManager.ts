import { AgentEngine } from "./AgentEngine";
import { ApprovalManager } from "./approval";
import { ToolRegistry } from "./toolRegistry";
import type { ModelTurnRunner } from "./modelTurn";
import type { WorkspaceInfo } from "../project/types";
import type { AgentTask } from "./types";
import { invoke } from "@tauri-apps/api/core";

export interface SubagentLimits { maxConcurrent:number; maxChildrenPerParent:number; maxDepth:number }
export interface SpawnSubagentInput { goal:string; parentId?:string; paths?:string[]; writePaths?:string[]; depth?:number; timeoutMs?:number }
export interface SubagentRecord { id:string; parentId:string|null; childIds:string[]; depth:number; paths:string[]; task:AgentTask; running:boolean }
export type AgentEngineFactory=(goal:string,parentId:string)=>AgentEngine;
interface StandaloneOptions {runnerFactory:()=>ModelTurnRunner;registryFactory?:()=>ToolRegistry;approvals?:ApprovalManager;workspace:WorkspaceInfo;maxConcurrent?:number;maxChildrenPerParent?:number;maxDepth?:number}

function standaloneRegistry(options:StandaloneOptions):ToolRegistry{
 const registry=options.registryFactory?.()??new ToolRegistry();
 if(typeof process!=="undefined"&&process.versions?.node){
  const read=registry.get("fs.read");
  if(read){registry.unregister("fs.read");registry.register({...read,handler:async(value)=>{const input=read.schema.parse(value) as {path:string};const fsModule="node:fs/promises";const pathModule="node:path";const [fs,pathApi]=await Promise.all([import(/* @vite-ignore */ fsModule) as Promise<typeof import("node:fs/promises")>,import(/* @vite-ignore */ pathModule) as Promise<typeof import("node:path")>]);const root=pathApi.resolve(options.workspace.root);const target=pathApi.resolve(root,input.path);const relative=pathApi.relative(root,target);if(relative===".."||relative.startsWith("../")||pathApi.isAbsolute(relative))throw new Error("OUTSIDE_WORKSPACE");const [content,stat]=await Promise.all([fs.readFile(target,"utf8"),fs.stat(target)]);return{operation:"read",content,metadata:{kind:"file",size:stat.size,modifiedAt:stat.mtimeMs,createdAt:stat.birthtimeMs,readOnly:false,isSymlink:false}};}});}
 }
 return registry;
}

const cleanPath=(value:string)=>{
 const parts:string[]=[];
 for(const part of value.replaceAll("\\","/").trim().split("/")){
  if(!part||part===".")continue;
  if(part===".."){if(parts.length===0)throw new Error(`PATH_LEASE_INVALID: ${value} escapes workspace`);parts.pop();continue;}
  parts.push(part);
 }
 return parts.join("/");
};
const overlaps=(a:string,b:string)=>a===b||a.startsWith(`${b}/`)||b.startsWith(`${a}/`);

export class SubagentManager {
 private readonly records=new Map<string,SubagentRecord>(); private readonly engines=new Map<string,AgentEngine>(); private readonly leases=new Map<string,string>();
 private readonly factory:AgentEngineFactory;private readonly standalone:boolean;
 private readonly limits:SubagentLimits;
 constructor(factoryOrOptions:AgentEngineFactory|StandaloneOptions,limits:SubagentLimits={maxConcurrent:4,maxChildrenPerParent:4,maxDepth:2}){this.standalone=typeof factoryOrOptions!=="function";this.limits=typeof factoryOrOptions==="function"?limits:{maxConcurrent:factoryOrOptions.maxConcurrent??limits.maxConcurrent,maxChildrenPerParent:factoryOrOptions.maxChildrenPerParent??limits.maxChildrenPerParent,maxDepth:factoryOrOptions.maxDepth??limits.maxDepth};this.factory=typeof factoryOrOptions==="function"?factoryOrOptions:(goal)=>new AgentEngine(goal,"AUTONOMOUS",{runner:factoryOrOptions.runnerFactory(),registry:standaloneRegistry(factoryOrOptions),approvals:factoryOrOptions.approvals??new ApprovalManager(()=>{}),workspace:factoryOrOptions.workspace});}
 register(engine:AgentEngine,parentId:string|null=null,paths:string[]=[]):SubagentRecord{
  const id=engine.task.id;if(this.records.has(id))throw new Error(`Agent already registered: ${id}`);
  const parent=parentId?this.records.get(parentId):undefined;if(parentId&&!parent)throw new Error(`Unknown parent agent: ${parentId}`);
  const record={id,parentId,childIds:[],depth:parent?parent.depth+1:0,paths:[],task:structuredClone(engine.task),running:false};this.records.set(id,record);this.engines.set(id,engine);if(parent)parent.childIds.push(id);this.acquireLeases(id,paths);return this.snapshot(id)!;
 }
 async spawn(input:SpawnSubagentInput):Promise<SubagentRecord>{
  await Promise.resolve();
  if(this.standalone&&!input.parentId){if((input.depth??0)>this.limits.maxDepth)throw new Error("SUBAGENT_MAX_DEPTH reached");if(this.runningCount()>=this.limits.maxConcurrent)throw new Error("SUBAGENT_CONCURRENCY_LIMIT reached");const goal=input.goal.trim();if(!goal)throw new Error("Sub-agent goal is invalid");const engine=this.factory(goal,"");this.register(engine,null,input.paths??input.writePaths??[]);const record=this.records.get(engine.task.id)!;record.depth=input.depth??0;record.running=true;try{record.task=structuredClone(await engine.run());}finally{record.running=false;this.releaseLeases(record.id);}return Object.assign(this.snapshot(record.id)!,structuredClone(record.task));}
  const parentId=input.parentId;if(!parentId)throw new Error("Parent agent is required");const parent=this.records.get(parentId);if(!parent)throw new Error(`Unknown parent agent: ${parentId}`);if(parent.depth>=this.limits.maxDepth)throw new Error("SUBAGENT_MAX_DEPTH reached");if(parent.childIds.length>=this.limits.maxChildrenPerParent)throw new Error("SUBAGENT_CHILD_LIMIT reached");if(this.runningCount()>=this.limits.maxConcurrent)throw new Error("SUBAGENT_CONCURRENCY_LIMIT reached");
  const goal=input.goal.trim();if(!goal||goal.length>4000)throw new Error("Sub-agent goal is invalid");const engine=this.factory(goal,parent.id);this.register(engine,parent.id,input.paths??input.writePaths??[]);const record=this.records.get(engine.task.id)!;record.running=true;
  try { record.task=structuredClone(await engine.run()); } finally { record.running=false;this.releaseLeases(record.id); }
  return this.snapshot(record.id)!;
 }
 acquireLeases(agentId:string,paths:string[]):void{const normalized=[...new Set(paths.map(cleanPath).filter(Boolean))];for(const path of normalized){for(const [leased,owner] of this.leases)if(owner!==agentId&&overlaps(path,leased))throw new Error(`PATH_LEASE_CONFLICT: ${path} overlaps ${leased} owned by ${owner}`);}for(const path of normalized)this.leases.set(path,agentId);const record=this.records.get(agentId);if(record)record.paths=normalized;}
 releaseLeases(agentId:string):void{for(const [path,owner] of this.leases)if(owner===agentId)this.leases.delete(path);const record=this.records.get(agentId);if(record)record.paths=[];}
 async cancel(id:string):Promise<void>{const record=this.records.get(id);if(!record)throw new Error(`Unknown agent: ${id}`);await Promise.all(record.childIds.map(child=>this.cancel(child)));await this.engines.get(id)?.stop();record.task=structuredClone(this.engines.get(id)?.task??record.task);record.running=false;this.releaseLeases(id);}
 pause(id:string):void{const engine=this.engines.get(id);if(!engine)throw new Error(`Unknown agent: ${id}`);engine.pause();}
 resume(id:string):void{const engine=this.engines.get(id);if(!engine)throw new Error(`Unknown agent: ${id}`);engine.resume();}
 provideUserInput(id:string,input:string):void{const engine=this.engines.get(id);if(!engine)throw new Error(`Unknown agent: ${id}`);engine.provideUserInput(input);}
 snapshot(id:string):SubagentRecord|undefined{const record=this.records.get(id);return record?structuredClone({...record,task:record.running?(this.engines.get(id)?.task??record.task):record.task}):undefined;}
 list(parentId?:string):SubagentRecord[]{return [...this.records.values()].filter(v=>parentId===undefined||v.parentId===parentId).map(v=>this.snapshot(v.id)!);}
 runningCount():number{return [...this.records.values()].filter(v=>v.running).length;}
}

export async function reconcileOrphanedSubagents():Promise<number>{
 const sessions=await invoke<Array<{id:string}>>("db_list_sessions",{limit:10_000,offset:0});let reconciled=0;
 for(const session of sessions){const snapshot=await invoke<{tasks?:Array<Record<string,unknown>>}>("db_get_session",{sessionId:session.id});for(const task of snapshot.tasks??[]){if(task.parentTaskId&&task.status==="RUNNING"){await invoke("db_save_task",{task:{...task,status:"CANCELLED",finishedAt:Date.now()}});reconciled+=1;}}}
 return reconciled;
}
