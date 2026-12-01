import { z } from "zod";
import type { WorkspaceInfo } from "../project/types";
import type { ChatMessage, ToolCall } from "../models/types";
import { normalizeModelError } from "../models/types";
import { ApprovalManager } from "./approval";
import { CompletionGuard, isVerificationCommand } from "./completionGuard";
import { ContextBuilder } from "./contextBuilder";
import type { ModelTurnRunner } from "./modelTurn";
import { mutationPath, summarizeResult, ToolRegistry } from "./toolRegistry";
import { sqliteClient } from "../storage";
import {
  DEFAULT_AGENT_LIMITS, type AgentEvent, type AgentLimits, type AgentMode, type AgentTask,
  type ApprovalRequest, type ToolObservation,
} from "./types";

export interface AgentEngineOptions {
  runner: ModelTurnRunner; registry: ToolRegistry; approvals: ApprovalManager; workspace: WorkspaceInfo;
  limits?: Partial<AgentLimits>; onEvent?: (event: AgentEvent, task: AgentTask) => void;
  onTask?: (task: AgentTask) => void;
  onStop?: () => Promise<void>;
  onStopHooks?: Array<() => void | Promise<void>>;
  memories?: Array<{title:string;content:string;scope:string}>;
  memoryRetriever?: (goal: string, workspace: WorkspaceInfo) => Promise<Array<{title:string;content:string;scope:string}>>;
  contextWindow?: number; maxOutputTokens?: number;
}

const now = () => Date.now();
const id = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalize(item)])
    );
  }
  return value;
};
const stable = (value: unknown) => JSON.stringify(canonicalize(value));

export class AgentEngine {
  readonly task: AgentTask;
  private readonly limits: AgentLimits;
  private readonly context = new ContextBuilder();
  private readonly guard = new CompletionGuard();
  private messages: ChatMessage[] = [];
  private stopped = false;
  private paused = false;
  private resumeWaiter: (() => void) | null = null;
  private userWaiter: ((input: string) => void) | null = null;
  private consecutiveErrors = 0;
  private contextCompactions = 0;
  private repeats = new Map<string, number>();

  constructor(goal: string, mode: Exclude<AgentMode, "ASK">, private readonly options: AgentEngineOptions) {
    const plan: string[] = [];
    this.limits = { ...DEFAULT_AGENT_LIMITS, ...options.limits };
    this.task = {
      id: id(), goal, mode, status: "IDLE", createdAt: now(), plan,
      steps: plan.map((title) => ({ id: id(), title, status: "PENDING" })), observations: [],
      toolCalls: [], modifiedFiles: [], commands: [], errors: [], verificationStatus: "PENDING", iteration: 0,
    };
  }

  private update(): void { this.options.onTask?.(structuredClone(this.task)); }
  private emit(name: AgentEvent["name"], summary: string, extra: Partial<AgentEvent> = {}): void {
    this.options.onEvent?.({ name, at: now(), summary, ...extra }, structuredClone(this.task));
    this.update();
  }
  private setStatus(status: AgentTask["status"]): void { this.task.status = status; this.update(); }
  private fail(message: string): AgentTask {
    this.task.status = "FAILED"; this.task.finishedAt = now(); this.task.errors.push(message);
    const step = this.task.steps.find((item) => item.status === "RUNNING"); if (step) step.status = "FAILED";
    this.emit("agent.failed", message); return this.task;
  }

  async run(): Promise<AgentTask> {
    this.task.startedAt = now(); this.setStatus("PLANNING");
    this.emit("agent.started", this.task.goal);
    const retrieved = this.options.memoryRetriever ? await this.options.memoryRetriever(this.task.goal, this.options.workspace) : this.options.memories;
    this.messages = this.context.build(this.task, this.options.workspace, retrieved);
    this.setStatus("RUNNING");
    while (!this.stopped && this.task.iteration < this.limits.maxIterations) {
      await this.waitIfPaused();
      if (this.stopped) break;
      this.task.iteration += 1;
      try {
        this.compactToConfiguredBudget();
        const turn = await this.options.runner.run(this.messages, this.options.registry.definitions());
        if (this.stopped) break;
        if (!turn.message.content && turn.toolCalls.length === 0) {
          this.consecutiveErrors += 1;
          this.task.errors.push("Model returned an empty response");
          this.messages.push({ role: "system", content: "Your response was empty. Use a tool or provide a concrete final answer.", toolCalls: [] });
          continue;
        }
        this.messages.push(turn.message);
        if (turn.toolCalls.length > 0) {
          for (const call of turn.toolCalls) {
            if (this.stopped) break;
            await this.waitIfPaused();
            await this.executeTool(call);
          }
          continue;
        }
        const content = typeof turn.message.content === "string" ? turn.message.content.trim() : "";
        if (content.startsWith("NEED_USER_INPUT:")) {
          this.setStatus("WAITING_USER");
          const input = await new Promise<string>((resolve) => { this.userWaiter = resolve; });
          this.userWaiter = null;
          if (this.stopped) break;
          this.messages.push({ role: "user", content: input, toolCalls: [] });
          this.setStatus("RUNNING");
          continue;
        }
        const decision = this.guard.evaluate(this.task);
        if (!decision.complete) {
          this.setStatus("VERIFYING"); this.emit("agent.verification.started", decision.reasons.join("; "));
          this.messages.push({ role: "system", content: `Completion blocked: ${decision.reasons.join("; ")}. Use available tools to verify or resolve this before answering.`, toolCalls: [] });
          this.setStatus("RUNNING");
          continue;
        }
        this.task.status = "COMPLETED"; this.task.finishedAt = now(); this.task.finalResult = content;
        this.emit("agent.completed", content || "Task completed"); return this.task;
      } catch (error) {
        const modelError = normalizeModelError(error);
        if (modelError.message.startsWith("MAX_")) return this.fail(modelError.message);
        if (modelError.code === "CANCELLED" && this.stopped) break;
        if (modelError.code === "CONTEXT_OVERFLOW" && this.contextCompactions < 4) {
          const targetTokens = Math.max(2_000, 12_000 >> this.contextCompactions);
          this.contextCompactions += 1; this.messages = this.context.compact(this.messages, targetTokens); continue;
        }
        this.consecutiveErrors += 1; this.task.errors.push(modelError.message);
        if (this.consecutiveErrors >= this.limits.maxConsecutiveErrors) return this.fail(modelError.message);
        this.messages.push({ role: "system", content: `Model request failed: ${modelError.message}. Reassess and continue without repeating the same action.`, toolCalls: [] });
      }
    }
    if (this.stopped) return this.cancelTask();
    return this.fail("MAX_ITERATIONS reached before completion");
  }

  private async executeTool(call: ToolCall): Promise<void> {
    if (this.task.toolCalls.length >= this.limits.maxToolCalls) throw new Error("MAX_TOOL_CALLS reached");
    if (call.function.name.startsWith("computer.") && this.task.toolCalls.filter((item) => item.name.startsWith("computer.")).length >= this.limits.maxComputerSteps) throw new Error("MAX_COMPUTER_STEPS reached");
    let checked: ReturnType<ToolRegistry["validate"]>;
    try { checked = this.options.registry.validate(call.function.name, call.function.arguments); }
    catch (error) { this.recordToolError(call, error instanceof z.ZodError ? error.issues[0]?.message ?? "Malformed arguments" : String(error)); return; }
    const key = `${call.function.name}:${stable(checked.argumentsValue)}`;
    const repeated = (this.repeats.get(key) ?? 0) + 1; this.repeats.set(key, repeated);
    if (repeated > this.limits.maxSameToolRetries + 1) throw new Error("LOOP_DETECTED: repeated identical tool call");
    if (repeated > this.limits.maxSameToolRetries) {
      this.recordToolError(call, "Repeated tool call blocked. Reassess using new evidence."); return;
    }
    const record: AgentTask["toolCalls"][number] = { id: call.id, name: call.function.name, arguments: checked.argumentsValue, risk: checked.risk, startedAt: now() };
    this.task.toolCalls.push(record); this.emit("agent.tool.requested", call.function.name, { tool: call.function.name, risk: checked.risk });
    let approved = false;
    if (this.options.approvals.requiresApproval(this.task.mode, checked.risk)) {
      const approvalArguments = call.function.name === "computer.type_text"
        ? { operation: "type_text", text: "[REDACTED]", characters: String((checked.argumentsValue as { text?: string }).text ?? "").length }
        : checked.argumentsValue;
      const request: ApprovalRequest = { id: call.id, tool: call.function.name, arguments: approvalArguments, risk: checked.risk, reason: "Dangerous actions always require explicit approval" };
      this.setStatus("WAITING_APPROVAL"); this.emit("agent.approval.requested", request.reason, { tool: request.tool, risk: request.risk });
      approved = await this.options.approvals.authorize(this.task.mode, request);
      if (this.stopped) return;
      this.setStatus("RUNNING");
      if (!approved) { this.recordToolError(call, "User rejected this action"); return; }
    }
    this.emit("agent.tool.started", call.function.name, { tool: call.function.name, risk: checked.risk });
    const started = performance.now();
    try {
      const result = await Promise.race([
        checked.tool.handler(checked.argumentsValue, { mode: this.task.mode, approved, spawnSubagent: (goal, paths) => this.spawnSubagent(goal, paths) }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Tool timed out after ${checked.tool.timeoutMs} ms`)), checked.tool.timeoutMs)),
      ]);
      if (call.function.name.startsWith("plan.")) this.applyPlanTool(call.function.name, result);
      const observation = this.observation(call.function.name, "success", summarizeResult(call.function.name, result), result, performance.now() - started);
      record.finishedAt = now(); record.observation = observation; this.task.observations.push(observation);
      for (const path of mutationPath(call.function.name, checked.argumentsValue)) if (!this.task.modifiedFiles.includes(path)) this.task.modifiedFiles.push(path);
      if (call.function.name === "terminal.exec") this.trackCommand(checked.argumentsValue, result);
      this.messages.push({ role: "tool", content: this.modelVisibleToolContent(observation), toolCallId: call.id, name: call.function.name, toolCalls: [] });
      this.consecutiveErrors = 0;
      this.emit("agent.tool.completed", observation.summary, { tool: call.function.name, risk: checked.risk });
    } catch (error) {
      record.finishedAt = now(); this.recordToolError(call, error instanceof Error ? error.message : String(error), performance.now() - started, record);
    }
  }

  private async spawnSubagent(goal:string, paths:string[]):Promise<{id:string;status:AgentTask["status"];summary:string;parentTaskId:string}> {
    void paths;
    const child = new AgentEngine(goal, this.task.mode, {
      ...this.options,
      approvals: new ApprovalManager(() => {}),
      onEvent: undefined,
      onTask: undefined,
    });
    const result = await child.run();
    try {
      const session=await sqliteClient.createSession({title:this.task.goal,workspaceRoot:this.options.workspace.root});
      const stored=(task:AgentTask,parentTaskId:string|null)=>({...structuredClone(task),sessionId:session.id,parentTaskId,modelProvider:"inherited",modelName:"subagent",summary:task.finalResult??null});
      await sqliteClient.saveTask(stored(this.task,null));
      await sqliteClient.saveTask(stored(result,this.task.id));
    } catch { /* Store-managed engines persist through callbacks; standalone tests may not expose SQLite. */ }
    return { id: result.id, status: result.status, summary: result.finalResult ?? result.errors.at(-1) ?? "Sub-agent finished", parentTaskId: this.task.id };
  }

  private observation(tool: string, status: "success" | "error", summary: string, data: unknown, durationMs: number): ToolObservation {
    const serialized = data === undefined ? "" : JSON.stringify(data); const limit = this.limits.maxObservationBytes; const truncated = serialized.length > limit;
    return { tool, status, summary, data: truncated ? serialized.slice(0, limit) : data, truncated, durationMs: Math.round(durationMs) };
  }
  private modelVisibleToolContent(observation: ToolObservation): ChatMessage["content"] {
    if (observation.tool !== "computer.screenshot" || !observation.data || typeof observation.data !== "object") return JSON.stringify(observation);
    const data = observation.data as Record<string, unknown>;
    const dataUrl = typeof data.base64DataUrl === "string" ? data.base64DataUrl : typeof data.dataUrl === "string" ? data.dataUrl : null;
    if (!dataUrl?.startsWith("data:image/png;base64,")) return JSON.stringify(observation);
    const metadata = { ...data }; delete metadata.dataUrl; delete metadata.base64DataUrl;
    return [
      { type: "text", text: JSON.stringify({ ...observation, data: metadata }) },
      { type: "image_url", image_url: { url: dataUrl, detail: "high" } },
    ];
  }
  private recordToolError(call: ToolCall, message: string, durationMs = 0, existing?: AgentTask["toolCalls"][number]): void {
    const observation = this.observation(call.function.name, "error", message, undefined, durationMs); observation.error = message;
    const record = existing ?? { id: call.id, name: call.function.name, arguments: call.function.arguments, risk: "DANGEROUS", startedAt: now() };
    if (!existing) this.task.toolCalls.push(record); record.finishedAt = now(); record.observation = observation;
    this.task.observations.push(observation); this.task.errors.push(message);
    this.consecutiveErrors += 1;
    this.messages.push({ role: "tool", content: JSON.stringify(observation), toolCallId: call.id, name: call.function.name, toolCalls: [] });
    this.emit("agent.tool.failed", message, { tool: call.function.name, risk: record.risk });
  }
  private trackCommand(value: unknown, result: unknown): void {
    const args = value as { command: string; args: string[]; cwd?: string }; const output = result as { exitCode?: number; durationMs: number; success: boolean };
    this.task.commands.push({ command: [args.command, ...args.args].join(" "), cwd: args.cwd, exitCode: output.exitCode, durationMs: output.durationMs, success: output.success });
    if (isVerificationCommand(args.command, args.args)) this.task.verificationStatus = output.success ? "PASSED" : "FAILED";
  }
  private applyPlanTool(name: string, result: unknown): void {
    if (name === "plan.set") {
      const value = result as { steps: AgentTask["steps"] };
      this.task.steps = value.steps.map((step) => ({ ...step }));
    } else if (name === "plan.update_step") {
      const value = result as { stepId: string; status: AgentTask["steps"][number]["status"]; title?: string; verification?: string };
      const step = this.task.steps.find((candidate) => candidate.id === value.stepId);
      if (!step) throw new Error(`Unknown plan step: ${value.stepId}`);
      step.status = value.status;
      if (value.title !== undefined) step.title = value.title;
      if (value.verification !== undefined) step.verification = value.verification;
      if (value.status === "RUNNING") this.emit("agent.step.started", step.title, { tool: name });
    }
    this.task.plan = this.task.steps.map((step) => step.title);
    this.emit("agent.plan.updated", this.task.plan.join(" → "));
  }
  private compactToConfiguredBudget(): void {
    const contextWindow = this.options.contextWindow;
    if (!contextWindow || contextWindow <= 0) return;
    const outputReserve = Math.max(0, this.options.maxOutputTokens ?? 0);
    const budget = Math.max(128, contextWindow - outputReserve);
    if (this.context.estimateTokens(this.messages) <= budget) return;
    this.messages = this.context.compact(this.messages, budget);
    this.contextCompactions += 1;
  }
  pause(): void { if (["RUNNING", "VERIFYING"].includes(this.task.status)) { this.paused = true; this.setStatus("PAUSED"); } }
  resume(): void { if (!this.paused) return; this.paused = false; this.setStatus("RUNNING"); this.resumeWaiter?.(); this.resumeWaiter = null; }
  provideUserInput(input: string): void { this.userWaiter?.(input); }
  async stop(): Promise<void> {
    this.stopped = true; this.options.approvals.rejectAll(); this.resume(); this.userWaiter?.("");
    const hooks = [this.options.onStop, ...(this.options.onStopHooks ?? [])].filter((hook): hook is () => void | Promise<void> => Boolean(hook));
    await Promise.allSettled([this.options.runner.cancel(), ...hooks.map((hook) => Promise.resolve().then(hook))]);
  }
  private waitIfPaused(): Promise<void> { return this.paused ? new Promise((resolve) => { this.resumeWaiter = resolve; }) : Promise.resolve(); }
  private cancelTask(): AgentTask { this.task.status = "CANCELLED"; this.task.finishedAt = now(); this.emit("agent.cancelled", "Task cancelled"); return this.task; }
}
