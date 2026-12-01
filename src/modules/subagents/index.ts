export { SubagentManager } from "../../agent/subagentManager";
export { createSubagentTools as createSubagentsTools } from "../../agent/toolRegistry";
export { SubagentsPanel } from "./SubagentsPanel";

import { invoke } from "@tauri-apps/api/core";

import { z } from "zod";
import type { AgentTool, ToolRegistry } from "../../agent/toolRegistry";

const spawnSchema=z.object({goal:z.string().min(1).max(4000),writePaths:z.array(z.string()).max(32).default([]),paths:z.array(z.string()).max(32).optional()});
const portableTools:AgentTool[]=[{
  name:"subagent.spawn",description:"Run an isolated child agent and return its completion summary.",schema:spawnSchema,
  parameters:{type:"object",properties:{goal:{type:"string"},writePaths:{type:"array",items:{type:"string"}}},required:["goal"],additionalProperties:false},
  risk:()=>"SAFE",definitionRisk:"READ",allowedActors:["AGENT"],timeoutMs:120_000,
  handler:(value,context)=>{const input=spawnSchema.parse(value);if(!context.spawnSubagent)throw new Error("Sub-agent runtime is unavailable");return context.spawnSubagent(input.goal,input.paths??input.writePaths);},
}];
export function registerSubagentsTools(registry:ToolRegistry){for(const tool of portableTools)if(!registry.get(tool.name))registry.register(tool);}
export const tools=portableTools;

export async function reconcileOrphanedSubagents():Promise<number>{
  const sessions=await invoke<Array<{id:string}>>("db_list_sessions",{limit:10_000,offset:0});
  let reconciled=0;
  for(const session of sessions){
    const snapshot=await invoke<{tasks?:Array<Record<string,unknown>>}>("db_get_session",{sessionId:session.id});
    for(const task of snapshot.tasks??[]){
      if(task.parentTaskId&&task.status==="RUNNING"){
        await invoke("db_save_task",{task:{...task,status:"CANCELLED",finishedAt:Date.now()}});
        reconciled+=1;
      }
    }
  }
  return reconciled;
}
