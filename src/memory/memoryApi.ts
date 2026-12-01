import { invoke } from "@tauri-apps/api/core";
export type MemoryScope = "session" | "task" | "project" | "long_term";
export interface MemoryEntry { id:string; scope:MemoryScope; workspaceRoot:string|null; title:string; content:string; metadata:unknown; createdAt:number; updatedAt:number }
export interface SaveMemoryInput { id?:string; scope:MemoryScope; workspaceRoot?:string|null; title:string; content:string; metadata?:unknown }
export const memoryApi={
  save:(input:SaveMemoryInput)=>invoke<MemoryEntry>("memory_store",{...input}),
  search:(query:string,workspaceRoot?:string|null,limit=8)=>invoke<MemoryEntry[]>("memory_search",{query,workspaceRoot:workspaceRoot??null,limit}),
  delete:(id:string)=>invoke<boolean>("memory_delete",{id}),
  list:(workspaceRoot?:string|null,limit=100)=>invoke<MemoryEntry[]>("memory_list",{workspaceRoot:workspaceRoot??null,limit}),
};
