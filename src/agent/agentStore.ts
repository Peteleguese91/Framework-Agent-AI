import { create } from "zustand";
import { computerApi } from "../computer/computerApi";
import { providerRegistry } from "../models/provider";
import { useModelStore } from "../models/modelStore";
import { useWorkspaceStore } from "../project/workspaceStore";
import { sqliteClient, type SqliteClient, type StoredAgentTask } from "../storage";
import { AgentEngine } from "./AgentEngine";
import { ApprovalManager } from "./approval";
import { ProviderTurnRunner } from "./modelTurn";
import { createSubagentTools, ToolRegistry } from "./toolRegistry";
import { SubagentManager } from "./subagentManager";
import { memoryApi } from "../memory/memoryApi";
import type { AgentEvent, AgentMode, AgentTask, ApprovalDecision, ApprovalRequest } from "./types";

export interface TaskSummary {
  id: string; goal: string; status: AgentTask["status"]; createdAt: number; finishedAt?: number;
  modifiedFiles: string[]; commands: number; finalResult?: string;
}
export interface ApprovalAuditEvent { at: number; request: ApprovalRequest; decision?: ApprovalDecision }

interface AgentStore {
  mode: AgentMode; task: AgentTask | null; events: AgentEvent[]; approval: ApprovalRequest | null;
  tasks:Map<string,AgentTask>; managers:Map<string,SubagentManager>; approvals:Map<string,ApprovalRequest>; eventsByTask:Map<string,AgentEvent[]>; approvalManagers:Map<string,ApprovalManager>;
  history: TaskSummary[]; error: string | null; initialized: boolean;
  initialize: () => Promise<void>; setMode: (mode: AgentMode) => void; start: (goal: string) => Promise<void>;
  submitUserInput: (input: string) => void; submitUserInputForTask: (taskId: string, input: string) => void;
  resolveApproval: (decision: ApprovalDecision) => void; resolveApprovalForTask:(taskId:string,decision:ApprovalDecision)=>void;
  pause: (taskId?:string) => void; resume: (taskId?:string) => void; stop: (taskId?:string) => Promise<void>; clear: () => void;
  manager: SubagentManager | null; activeEngineId: string | null; approvalManager: ApprovalManager | null;
}

let auditEvents: AgentEvent[] = [];
let auditApprovals: ApprovalAuditEvent[] = [];
let persistApprovalDecision: ((approval: ApprovalRequest, decision: ApprovalDecision, details: unknown) => void) | null = null;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function taskSummary(task: Pick<StoredAgentTask, "id" | "goal" | "status" | "createdAt" | "finishedAt" | "modifiedFiles" | "commands" | "finalResult">): TaskSummary {
  return { id: task.id, goal: task.goal, status: task.status, createdAt: task.createdAt,
    finishedAt: task.finishedAt ?? undefined, modifiedFiles: [...task.modifiedFiles],
    commands: task.commands.length, finalResult: task.finalResult ?? undefined };
}

export async function loadAgentHistory(client: SqliteClient = sqliteClient): Promise<TaskSummary[]> {
  const sessions = await client.listSessions({ limit: 100, offset: 0 });
  const details = await Promise.all(sessions.map(async (session) => {
    try { return await client.getSession(session.id); } catch { return null; }
  }));
  return details.flatMap((detail) => detail?.tasks ?? [])
    .sort((a, b) => (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt))
    .slice(0, 20).map(taskSummary);
}

function saveInput(task: AgentTask, sessionId: string, modelProvider: string, modelName: string, parentTaskId:string|null=null) {
  return { ...structuredClone(task), sessionId, parentTaskId, modelProvider, modelName, summary: null };
}

export const useAgentStore = create<AgentStore>((set, get) => ({
  mode: "ASK", task: null, tasks:new Map(),managers:new Map(),approvals:new Map(),eventsByTask:new Map(),approvalManagers:new Map(),events: [], approval: null, history: [], error: null, initialized: false, manager:null, activeEngineId:null, approvalManager:null,
  initialize: async () => {
    try { set({ history: await loadAgentHistory(), initialized: true }); }
    catch (error) { set({ error: `Unable to load agent history: ${message(error)}`, initialized: true }); }
  },
  setMode: (mode) => { if (!get().task || ["COMPLETED", "FAILED", "CANCELLED"].includes(get().task!.status)) set({ mode }); },
  start: async (goal) => {
    const clean = goal.trim(); if (!clean || get().mode === "ASK") return;
    const workspace = useWorkspaceStore.getState().workspace;
    const settings = useModelStore.getState().settings;
    if (!workspace) { set({ error: "Open a workspace before starting an agent task" }); return; }
    if (!settings.model) { set({ error: "Select a model before starting an agent task" }); return; }
    // Text-only providers remain useful: transparently execute the request via
    // the chat store without exposing tools or forcing tool_choice.
    if (!settings.capabilities.supportsTools) {
      set({ error: null });
      try {
        const response = await providerRegistry.get(settings.provider).chat(settings, {
          messages: [{ role: "user", content: clean, toolCalls: [] }],
          tools: [],
        });
        useModelStore.setState((state) => ({
          messages: [
            ...state.messages,
            { id: `non-agentic-user-${Date.now()}`, role: "user", content: clean, toolCalls: [] },
            { id: `non-agentic-assistant-${Date.now()}`, ...response.message },
          ],
          usage: response.usage ?? null,
          error: null,
          generating: false,
          activeRequestId: null,
        }));
      } catch (error) { set({ error: message(error) }); }
      return;
    }
    const mode = get().mode; if (mode === "ASK") return;
    const provider = providerRegistry.get(settings.provider);
    let memories: Awaited<ReturnType<typeof memoryApi.search>> = [];
    try {
      const results = await memoryApi.search(clean, workspace.root, 6);
      memories = Array.isArray(results) ? results : [];
    } catch { /* memory retrieval is best effort */ }
    let session;
    try { session = await sqliteClient.createSession({ title: clean, workspaceRoot: workspace.root }); }
    catch (error) { set({ error: `Unable to create agent session: ${message(error)}` }); return; }

    let persistence = Promise.resolve();
    let persistenceError: string | null = null;
    let rootEngineId="";
    const enqueue = (operation: () => Promise<unknown>) => {
      persistence = persistence.then(operation).then(() => undefined, (error: unknown) => {
        persistenceError = message(error); set({ error: `Agent persistence failed: ${persistenceError}` });
      });
    };
    const persistTask = (task: AgentTask,parentTaskId:string|null=null) => enqueue(async () => {
      await sqliteClient.saveTask(saveInput(task, session.id, settings.provider, settings.model,parentTaskId));
      await sqliteClient.updatePlanSteps(task.id, task.steps);
    });
    const appendAudit = (entry: Parameters<SqliteClient["appendAudit"]>[0]) => enqueue(() => sqliteClient.appendAudit({
      ...entry, sessionId: session.id, taskId: entry.taskId ?? rootEngineId,
    }));
    persistApprovalDecision = (approval, decision, details) => appendAudit({
      category: "approval", action: "approval.resolved", risk: approval.risk,
      approved: decision === "APPROVE_ONCE", actor: "USER", target: approval.tool,
      outcome: decision, details,
    });

    auditEvents = []; auditApprovals = [];
    const approvalManager = new ApprovalManager((approval) => {
      const audit = { at: Date.now(), request: structuredClone(approval) };
      auditApprovals.push(audit);
      appendAudit({ category: "approval", action: "approval.requested", risk: approval.risk,
        approved: null, actor: "AGENT", target: approval.tool, details: audit });
      set(state=>({ approval,approvals:new Map(state.approvals).set(rootEngineId,approval) }));
    });
    const manager=new SubagentManager((childGoal,parentId)=>makeEngine(childGoal,parentId));
    const makeEngine=(childGoal:string,parentId:string):AgentEngine=>{
      const registry=new ToolRegistry();
      registry.unregisterByPrefix("subagent.");
      let ownerId="";
      const childApprovals=new ApprovalManager((approval)=>set(state=>({approval,approvals:new Map(state.approvals).set(ownerId,approval)})));
      const child=new AgentEngine(childGoal,mode,{runner:new ProviderTurnRunner(provider,settings),registry,approvals:childApprovals,workspace,memories,onTask:(task)=>{persistTask(task,parentId);set(state=>({tasks:new Map(state.tasks).set(task.id,structuredClone(task))}));},onStop:()=>computerApi.stop()});ownerId=child.task.id;
      for(const tool of createSubagentTools(manager,child.task.id))registry.register(tool);
      return child;
    };
    const registry=new ToolRegistry();
    registry.unregisterByPrefix("subagent.");
    const engine = new AgentEngine(clean, mode, {
      runner: new ProviderTurnRunner(provider, settings), registry, approvals: approvalManager, workspace, memories,
      onEvent: (event, task) => {
        auditEvents = [...auditEvents, event].slice(-200); persistTask(task);
        appendAudit({ category: "agent", action: event.name, risk: event.risk ?? "SAFE", approved: null,
          actor: "AGENT", taskId: task.id, target: event.tool ?? null, outcome: event.summary, details: event });
        set(state=>({ events: auditEvents,eventsByTask:new Map(state.eventsByTask).set(task.id,auditEvents),tasks:new Map(state.tasks).set(task.id,structuredClone(task)) }));
      },
      onTask: (task) => { persistTask(task); set(state=>({ task,tasks:new Map(state.tasks).set(task.id,structuredClone(task)) })); }, onStop: () => computerApi.stop(),
    });
    rootEngineId=engine.task.id;
    manager.register(engine);
    for(const tool of createSubagentTools(manager,engine.task.id))registry.register(tool);
    const initialTask = structuredClone(engine.task);
    set(state=>({ task: initialTask,tasks:new Map(state.tasks).set(initialTask.id,initialTask),managers:new Map(state.managers).set(initialTask.id,manager),approvalManagers:new Map(state.approvalManagers).set(initialTask.id,approvalManager), events: [], approval: null, error: null,manager,activeEngineId:engine.task.id,approvalManager }));
    try {
      await sqliteClient.saveMessage(session.id, { role: "user", content: clean, createdAt: initialTask.createdAt });
      persistTask(initialTask);
      const task = await engine.run(); persistTask(task);
      await persistence;
      if (task.finalResult) await sqliteClient.saveMessage(session.id, { role: "assistant", content: task.finalResult, createdAt: task.finishedAt }, task.id);
      const history=await loadAgentHistory();
      set(state=>({ task,tasks:new Map(state.tasks).set(task.id,structuredClone(task)), history, approval: null,
        error: persistenceError ? `Agent persistence failed: ${message(persistenceError)}` : null }));
    } catch (error) { await persistence; set({ error: message(error), approval: null }); }
  },
  submitUserInput: (input) => {const s=get();if(s.activeEngineId)s.manager?.provideUserInput(s.activeEngineId,input);},
  submitUserInputForTask: (taskId, input) => {const s=get();s.managers.get(taskId)?.provideUserInput(taskId,input);},
  resolveApproval: (decision) => {
    const approval = get().approval; if (!approval) return;
    const pending = [...auditApprovals].reverse().find((event) => event.request.id === approval.id && event.decision === undefined);
    if (pending) pending.decision = decision;
    persistApprovalDecision?.(approval, decision, pending ?? { request: approval, decision });
    get().approvalManager?.resolve(approval.id, decision); set({ approval: null });
  },
  resolveApprovalForTask: (taskId,decision) => {
    const state=get();const approval=state.approvals.get(taskId);if(!approval)return;
    state.approvalManagers.get(taskId)?.resolve(approval.id,decision);
    set(current=>{const approvals=new Map(current.approvals);approvals.delete(taskId);return {approvals,approval:current.approval?.id===approval.id?null:current.approval};});
  },
  pause: (taskId) => {const s=get();const id=taskId??s.activeEngineId;if(id)s.managers.get(id)?.pause(id);}, resume: (taskId) => {const s=get();const id=taskId??s.activeEngineId;if(id)s.managers.get(id)?.resume(id);},
  stop: async (taskId) => {const s=get();const id=taskId??s.activeEngineId;if(id)await s.managers.get(id)?.cancel(id);},
  clear: () => { if (!get().task || ["COMPLETED", "FAILED", "CANCELLED"].includes(get().task!.status)) set({ task: null, events: [], error: null }); },
}));
