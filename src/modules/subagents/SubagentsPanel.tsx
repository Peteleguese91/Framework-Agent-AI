import { useAgentStore } from "../../agent/agentStore";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
export function SubagentsPanel(){
 const manager=useAgentStore(state=>state.manager);const active=useAgentStore(state=>state.activeEngineId);const records=manager?.list()??[];
 if(!active||records.length<2)return null;
 return <section className="subagents-panel" aria-label="Sub-agents"><small>SUB-AGENTS</small>{records.filter(r=>r.parentId).map(record=><article key={record.id}><strong>{record.task.goal}</strong><span>{record.running?"RUNNING":record.task.status}</span><small>Parent: {record.parentId}</small>{record.paths.length?<code>{record.paths.join(", ")}</code>:<small>No active path lease</small>}</article>)}</section>;
}

interface StoredSubagent {id:string;parentTaskId?:string|null;goal:string;status:string;modifiedFiles?:string[];leases?:string[]}
export function SubagentsBrowser({onClose}:{onClose:()=>void}){
 const [records,setRecords]=useState<StoredSubagent[]>([]);const [error,setError]=useState("");
 useEffect(()=>{if(!(window as {__TAURI_INTERNALS__?:unknown}).__TAURI_INTERNALS__){setRecords([]);return;}void invoke<StoredSubagent[]>("subagent_list").then(value=>setRecords(Array.isArray(value)?value:[])).catch(reason=>setError(reason instanceof Error?reason.message:String(reason)));},[]);
 return <div className="browser-backdrop" onClick={onClose}><section className="browser-panel" aria-label="Sub-agents hierarchy" onClick={(event)=>event.stopPropagation()}><header><div><small>SUB-AGENTS</small><h2>Task hierarchy</h2></div><button onClick={onClose}>×</button></header>
  <p className="kiri-tool-desc">Visualizza la gerarchia dei sotto-agenti attivi, i task delegati e i file su cui stanno lavorando in parallelo.</p>
  {records.map(record=><article key={record.id}><strong>{record.goal}</strong><span>{record.status}</span><small>{record.parentTaskId?`Child ${record.id} · Parent ${record.parentTaskId}`:`Parent ${record.id}`}</small>{[...(record.leases??[]),...(record.modifiedFiles??[])].map(path=><code key={path}>{path}</code>)}</article>)}
  {error?<p role="alert">{error}</p>:null}</section></div>;
}
