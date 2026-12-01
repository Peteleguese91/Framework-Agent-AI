import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useWorkspaceStore } from "../project/workspaceStore";
import { memoryApi, type MemoryEntry } from "./memoryApi";
import { mcpApi, mcpConfigSchema, type McpTool } from "../plugins/mcpApi";

export function KnowledgePanel(){
 const root=useWorkspaceStore((s)=>s.workspace?.root); const [query,setQuery]=useState(""); const [title,setTitle]=useState(""); const [content,setContent]=useState(""); const [entries,setEntries]=useState<MemoryEntry[]>([]);
 const [endpoint,setEndpoint]=useState(""); const [tools,setTools]=useState<McpTool[]>([]); const [error,setError]=useState<string|null>(null);
 const [servers,setServers]=useState<Array<{id:string;name?:string;connected?:boolean}>>([]);
 const refreshMcp=useCallback(async()=>{try{const [nextServers,nextTools]=await Promise.all([invoke<Array<{id:string;name?:string;connected?:boolean}>>("mcp_list_servers"),invoke<McpTool[]>("mcp_refresh_tools")]);setServers(Array.isArray(nextServers)?nextServers:[]);setTools(Array.isArray(nextTools)?nextTools:[]);}catch{/* Manual endpoint mode remains available. */}},[]);
 useEffect(()=>{void refreshMcp();},[refreshMcp]);
 const refreshMemory=useCallback(async()=>{try{const value=await memoryApi.list(root);setEntries(Array.isArray(value)?value:[]);}catch{setEntries([]);}},[root]);
 useEffect(()=>{void refreshMemory();},[refreshMemory]);
 const search=async()=>{try{setEntries(await memoryApi.search(query||content||title,root));setError(null);}catch(e){setError(String(e));}};
 const add=async()=>{if(!content.trim())return;try{await memoryApi.save({scope:"project",workspaceRoot:root,title:title.trim()||content.trim().slice(0,80),content:content.trim()});setTitle("");setContent("");setEntries(await memoryApi.search(content.trim(),root));}catch(e){setError(String(e));}};
 const connect=async()=>{const parsed=mcpConfigSchema.safeParse({endpoint});if(!parsed.success){setError(parsed.error.issues[0]?.message??"Invalid endpoint");return;}try{setTools(await mcpApi.listTools(parsed.data));setError(null);}catch(e){setError(String(e));}};
 return <section className="knowledge-panel" aria-label="Memory and MCP"><button type="button" aria-label="Memory and MCP">Memory &amp; MCP</button>
  <section aria-label="Project memory"><input aria-label="Search query" value={query} onChange={e=>setQuery(e.target.value)}/><button onClick={()=>void search()}>Search</button>
   <input aria-label="Title" placeholder="Title" value={title} onChange={e=>setTitle(e.target.value)}/><textarea aria-label="Content" value={content} onChange={e=>setContent(e.target.value)}/><button aria-label="Add memory" onClick={()=>void add()}>Save</button>
   {entries.map(e=><article key={e.id}><strong>{e.title}</strong><p>{e.content}</p><button onClick={()=>void memoryApi.delete(e.id).then(refreshMemory)}>Delete</button></article>)}</section>
  <section aria-label="MCP servers"><input aria-label="MCP endpoint" placeholder="https://…/mcp" value={endpoint} onChange={e=>setEndpoint(e.target.value)}/><button onClick={()=>void connect()}>List tools</button>
   <button onClick={()=>void refreshMcp()}>Refresh</button>
   <ul>{servers.map(server=><li key={server.id}><strong>{server.name??server.id}</strong> {server.connected?"connected":"disconnected"}</li>)}</ul>
   <ul>{tools.map(t=><li key={t.name}><strong>{t.name}</strong> {t.description}</li>)}</ul></section>{error?<div role="alert">{error}</div>:null}
 </section>;
}
