import { z } from "zod";
import type { ToolDefinition } from "../models/types";
import { terminalApi } from "../terminal/terminalApi";
import type { ExecResult } from "../terminal/types";
import { runAgentFilesystemTool, type FilesystemAction, type FilesystemResult } from "../tools/filesystem";
import { analyzeCommandRisk } from "./commandRisk";
import type { AgentMode, AgentRisk } from "./types";
import { computerApi, type ComputerRequest } from "../computer/computerApi";
import type { SubagentManager } from "./subagentManager";
import { invoke } from "@tauri-apps/api/core";

export interface ToolExecutionContext { mode: Exclude<AgentMode, "ASK">; approved: boolean; spawnSubagent?: (goal:string, paths:string[])=>Promise<unknown> }
export interface AgentTool {
  name: string; description: string; schema: z.ZodType; parameters: Record<string, unknown>;
  risk: (argumentsValue: unknown) => AgentRisk; definitionRisk: ToolDefinition["riskLevel"]; allowedActors: readonly ["AGENT"];
  timeoutMs: number; handler: (argumentsValue: unknown, context: ToolExecutionContext) => Promise<unknown>;
}

const path = z.string().min(1);
const limit = z.number().int().min(1).max(200).default(100);
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const string = { type: "string" };
const boolean = { type: "boolean" };
const integer = { type: "integer" };

function fsTool<T extends FilesystemAction>(
  name: string, description: string, schema: z.ZodType<T>, parameters: Record<string, unknown>,
  risk: AgentRisk | ((value: T) => AgentRisk), timeoutMs = 30_000,
): AgentTool {
  return {
    name, description, schema, parameters, allowedActors: ["AGENT"], timeoutMs,
    definitionRisk: typeof risk === "function" ? "DANGEROUS" : risk === "SAFE" ? "READ" : "WRITE",
    risk: (value) => typeof risk === "function" ? risk(schema.parse(value)) : risk,
    handler: (value, context) => runAgentFilesystemTool(schema.parse(value), context.mode, context.approved),
  };
}

const tools: AgentTool[] = [
  fsTool("fs.list", "List entries in a workspace directory.", z.object({ operation: z.literal("list").default("list"), path: z.string(), limit }), object({ path: string, limit: { ...integer, minimum: 1, maximum: 200 } }, ["path"]), "SAFE"),
  fsTool("fs.read", "Read a workspace text file up to the full-read limit.", z.object({ operation: z.literal("read").default("read"), path }), object({ path: string }, ["path"]), "SAFE"),
  fsTool("fs.read_range", "Read a bounded byte range from a workspace text file.", z.object({ operation: z.literal("read_range").default("read_range"), path, startByte: z.number().int().nonnegative(), length: z.number().int().min(1).max(262144) }), object({ path: string, startByte: { ...integer, minimum: 0 }, length: { ...integer, minimum: 1, maximum: 262144 } }, ["path", "startByte", "length"]), "SAFE"),
  fsTool("fs.write", "Atomically replace a text file when expectedContent still matches.", z.object({ operation: z.literal("write").default("write"), path, content: z.string(), expectedContent: z.string() }), object({ path: string, content: string, expectedContent: string }, ["path", "content", "expectedContent"]), "MODERATE"),
  fsTool("fs.patch", "Apply minimal line hunks with exact old-line context.", z.object({ operation: z.literal("patch").default("patch"), path, hunks: z.array(z.object({ startLine: z.number().int().min(1), oldLines: z.array(z.string()), newLines: z.array(z.string()) })).min(1).max(100) }), object({ path: string, hunks: { type: "array", items: object({ startLine: integer, oldLines: { type: "array", items: string }, newLines: { type: "array", items: string } }, ["startLine", "oldLines", "newLines"]) } }, ["path", "hunks"]), "MODERATE"),
  fsTool("fs.create", "Create a new workspace text file without overwriting.", z.object({ operation: z.literal("create").default("create"), path, content: z.string() }), object({ path: string, content: string }, ["path", "content"]), "MODERATE"),
  fsTool("fs.delete", "Delete a workspace path. Recursive deletion is dangerous.", z.object({ operation: z.literal("delete").default("delete"), path, recursive: z.boolean().default(false) }), object({ path: string, recursive: boolean }, ["path", "recursive"]), (value) => value.recursive ? "DANGEROUS" : "MODERATE"),
  fsTool("fs.move", "Move or rename a workspace path.", z.object({ operation: z.literal("move").default("move"), from: path, to: path }), object({ from: string, to: string }, ["from", "to"]), "MODERATE"),
  fsTool("fs.copy", "Copy a workspace file or directory.", z.object({ operation: z.literal("copy").default("copy"), from: path, to: path, recursive: z.boolean().default(false) }), object({ from: string, to: string, recursive: boolean }, ["from", "to", "recursive"]), "MODERATE"),
  fsTool("fs.mkdir", "Create a workspace directory.", z.object({ operation: z.literal("mkdir").default("mkdir"), path }), object({ path: string }, ["path"]), "MODERATE"),
  fsTool("fs.exists", "Check whether a workspace-relative path exists.", z.object({ operation: z.literal("exists").default("exists"), path }), object({ path: string }, ["path"]), "SAFE"),
  fsTool("fs.stat", "Read consistent metadata for a workspace path.", z.object({ operation: z.literal("stat").default("stat"), path }), object({ path: string }, ["path"]), "SAFE"),
  fsTool("fs.search", "Search workspace filenames, paths, or text content.", z.object({ operation: z.literal("search").default("search"), query: z.string().min(1).max(256), mode: z.enum(["filename", "path", "content"]), limit }), object({ query: string, mode: { type: "string", enum: ["filename", "path", "content"] }, limit: integer }, ["query", "mode"]), "SAFE", 60_000),
  fsTool("fs.glob", "Find workspace paths using ignore-aware glob matching.", z.object({ operation: z.literal("glob").default("glob"), pattern: z.string().min(1).max(256), limit }), object({ pattern: string, limit: integer }, ["pattern"]), "SAFE", 60_000),
];

const planStatus = z.enum(["PENDING", "RUNNING", "DONE", "FAILED", "BLOCKED", "SKIPPED"]);
const planStep = z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(500),
  status: planStatus.default("PENDING"),
  verification: z.string().min(1).max(2_000).optional(),
});
const planStepParameters = object({
  id: string,
  title: string,
  status: { type: "string", enum: planStatus.options },
  verification: string,
}, ["id", "title", "status"]);
const planSetSchema = z.object({ steps: z.array(planStep).min(1).max(100) }).superRefine((value, context) => {
  const seen = new Set<string>();
  value.steps.forEach((step, index) => {
    if (seen.has(step.id)) context.addIssue({ code: "custom", path: ["steps", index, "id"], message: `Duplicate step id: ${step.id}` });
    seen.add(step.id);
  });
});
const planUpdateSchema = z.object({
  stepId: z.string().min(1).max(128), status: planStatus,
  title: z.string().min(1).max(500).optional(), verification: z.string().min(1).max(2_000).optional(),
});
tools.push(
  {
    name: "plan.set", description: "Create or revise the task plan. Preserve stable step IDs when revising an existing plan.",
    schema: planSetSchema,
    parameters: object({ steps: { type: "array", minItems: 1, maxItems: 100, items: planStepParameters } }, ["steps"]),
    risk: () => "SAFE", definitionRisk: "READ", allowedActors: ["AGENT"], timeoutMs: 1_000,
    handler: (value) => Promise.resolve(planSetSchema.parse(value)),
  },
  {
    name: "plan.update_step", description: "Explicitly update one existing plan step after its lifecycle state changes.",
    schema: planUpdateSchema,
    parameters: object({ stepId: string, status: { type: "string", enum: planStatus.options }, title: string, verification: string }, ["stepId", "status"]),
    risk: () => "SAFE", definitionRisk: "READ", allowedActors: ["AGENT"], timeoutMs: 1_000,
    handler: (value) => Promise.resolve(planUpdateSchema.parse(value)),
  },
);

const roadmapTool=(name:string,risk:AgentRisk,handler:AgentTool["handler"]):AgentTool=>({name,description:`GravityForge ${name} capability.`,schema:z.record(z.string(),z.unknown()),parameters:{type:"object",additionalProperties:true},risk:()=>risk,definitionRisk:risk==="SAFE"?"READ":"WRITE",allowedActors:["AGENT"],timeoutMs:60_000,handler});
tools.push(
  roadmapTool("git.status","SAFE",()=>invoke("git_status")),
  roadmapTool("git.diff","SAFE",(value)=>invoke("git_diff",value as Record<string,unknown>)),
  roadmapTool("git.stage","MODERATE",(value)=>invoke("git_stage",value as Record<string,unknown>)),
  roadmapTool("git.unstage","MODERATE",(value)=>invoke("git_unstage",value as Record<string,unknown>)),
  roadmapTool("git.commit","MODERATE",(value)=>invoke("git_commit",value as Record<string,unknown>)),
  roadmapTool("browser.navigate","MODERATE",(value)=>invoke("browser_navigate",value as Record<string,unknown>)),
  roadmapTool("browser.dom_text","SAFE",()=>invoke("browser_dom_text")),
  roadmapTool("browser.screenshot","SAFE",()=>invoke("browser_screenshot")),
  roadmapTool("vision.ocr","SAFE",(value)=>invoke("vision_ocr",value as Record<string,unknown>)),
  roadmapTool("vision.analyze","SAFE",(value)=>invoke("vision_analyze",value as Record<string,unknown>)),
  roadmapTool("memory.search","SAFE",(value)=>invoke("memory_search",value as Record<string,unknown>)),
  roadmapTool("memory.store","MODERATE",(value)=>invoke("memory_store",value as Record<string,unknown>)),
  roadmapTool("memory.delete","MODERATE",(value)=>invoke("memory_delete",value as Record<string,unknown>)),
  roadmapTool("subagent.list","SAFE",()=>invoke("subagent_list")),
);

const terminalSchema = z.object({
  command: z.string().min(1), args: z.array(z.string()).default([]), cwd: z.string().optional(),
  timeoutMs: z.number().int().min(1).max(3_600_000).default(120_000),
  env: z.record(z.string(), z.string()).default({}),
});
const terminalTool: AgentTool = {
  name: "terminal.exec", description: "Run a non-interactive program in the workspace with bounded output and timeout.",
  schema: terminalSchema,
  parameters: object({ command: string, args: { type: "array", items: string }, cwd: string, timeoutMs: { ...integer, minimum: 1, maximum: 3600000 }, env: { type: "object", additionalProperties: { type: "string" } } }, ["command"]),
  risk: (value) => { const parsed = terminalSchema.parse(value); return analyzeCommandRisk(parsed.command, parsed.args).risk; },
  definitionRisk: "DANGEROUS",
  allowedActors: ["AGENT"], timeoutMs: 3_600_000,
  handler: (value, context): Promise<ExecResult> => terminalApi.exec({ ...terminalSchema.parse(value), actor: "AGENT", approvalMode: context.mode, approved: context.approved }),
};
tools.push(terminalTool);

function computerTool(
  name: string, description: string, schema: z.ZodType, parameters: Record<string, unknown>,
  risk: AgentRisk | ((value: unknown) => AgentRisk), timeoutMs = 30_000,
): AgentTool {
  return {
    name, description, schema, parameters, allowedActors: ["AGENT"], timeoutMs,
    definitionRisk: typeof risk === "function" || risk === "DANGEROUS" ? "DANGEROUS" : risk === "SAFE" ? "READ" : "WRITE",
    risk: (value) => typeof risk === "function" ? risk(value) : risk,
    handler: (value, context) => computerApi.execute(value as ComputerRequest, context.approved),
  };
}
const op = <T extends string>(value: T) => z.literal(value).default(value);
const coordinate = z.number().int().min(-32768).max(32767);
const mouseButton = z.enum(["left", "right", "middle"]);
const noArgs = () => object({}, []);
const destructiveHotkey = (value: unknown) => {
  const keys = ((value as { keys?: string[] }).keys ?? []).map((key) => key.toLowerCase());
  return (keys.includes("alt") && keys.includes("f4")) || ((keys.includes("ctrl") || keys.includes("control")) && keys.some((key) => ["q", "w", "delete"].includes(key)));
};
const sensitiveText = (value: unknown) => /password|passwd|api_key|secret|token|sudo/iu.test((value as { text?: string }).text ?? "");

tools.push(
  computerTool("computer.get_displays", "List portal-authorized displays and their coordinate bounds.", z.object({ operation: op("get_displays") }), noArgs(), "SAFE"),
  computerTool("computer.get_active_window", "Read the active window when the desktop exposes this safely.", z.object({ operation: op("get_active_window") }), noArgs(), "SAFE"),
  computerTool("computer.list_windows", "List windows using stable desktop-provided identifiers when available.", z.object({ operation: op("list_windows") }), noArgs(), "SAFE"),
  computerTool("computer.screenshot", "Request a user-consented portal screenshot for desktop verification. No OCR is performed.", z.object({ operation: op("screenshot") }), noArgs(), "SAFE", 120_000),
  computerTool("computer.open_app", "Launch a validated executable directly, without a shell.", z.object({ operation: op("open_app"), application: z.string().regex(/^[A-Za-z0-9._+-]{1,128}$/u), arguments: z.array(z.string().max(1024)).max(32).default([]) }), object({ application: string, arguments: { type: "array", items: string, maxItems: 32 } }, ["application"]), (value) => {
    const parsed = value as { application: string; arguments: string[] };
    const risk = analyzeCommandRisk(parsed.application, parsed.arguments).risk;
    return risk === "SAFE" ? "MODERATE" : risk;
  }),
  computerTool("computer.focus_window", "Focus a window by a stable identifier obtained from list_windows.", z.object({ operation: op("focus_window"), window_id: z.string().min(1).max(128) }), object({ window_id: string }, ["window_id"]), "MODERATE"),
  computerTool("computer.move_mouse", "Move the pointer to an authorized display coordinate.", z.object({ operation: op("move_mouse"), x: coordinate, y: coordinate }), object({ x: integer, y: integer }, ["x", "y"]), "MODERATE"),
  computerTool("computer.click", "Click a pointer button, optionally after moving to a coordinate.", z.object({ operation: op("click"), button: mouseButton.default("left"), x: coordinate.optional(), y: coordinate.optional() }).refine((v) => (v.x === undefined) === (v.y === undefined), "x and y must be supplied together"), object({ button: { type: "string", enum: ["left", "right", "middle"] }, x: integer, y: integer }), "MODERATE"),
  computerTool("computer.double_click", "Double-click a pointer button, optionally at a coordinate.", z.object({ operation: op("double_click"), button: mouseButton.default("left"), x: coordinate.optional(), y: coordinate.optional() }).refine((v) => (v.x === undefined) === (v.y === undefined), "x and y must be supplied together"), object({ button: { type: "string", enum: ["left", "right", "middle"] }, x: integer, y: integer }), "MODERATE"),
  computerTool("computer.scroll", "Send bounded horizontal or vertical scroll steps.", z.object({ operation: op("scroll"), delta_x: z.number().int().min(-100).max(100).default(0), delta_y: z.number().int().min(-100).max(100).default(0) }), object({ delta_x: integer, delta_y: integer }), "MODERATE"),
  computerTool("computer.type_text", "Type bounded text into the focused application. Text is redacted from audit records.", z.object({ operation: op("type_text"), text: z.string().max(4096) }), object({ text: string }, ["text"]), (value) => sensitiveText(value) ? "DANGEROUS" : "MODERATE"),
  computerTool("computer.key_press", "Press and release one named key.", z.object({ operation: op("key_press"), key: z.string().min(1).max(32) }), object({ key: string }, ["key"]), "MODERATE"),
  computerTool("computer.hotkey", "Press a bounded key combination; destructive shortcuts require approval.", z.object({ operation: op("hotkey"), keys: z.array(z.string().min(1).max(32)).min(2).max(5) }), object({ keys: { type: "array", items: string, minItems: 2, maxItems: 5 } }, ["keys"]), (value) => destructiveHotkey(value) ? "DANGEROUS" : "MODERATE"),
  computerTool("computer.close_window", "Close a window by stable identifier when supported. Always requires approval.", z.object({ operation: op("close_window"), window_id: z.string().min(1).max(128) }), object({ window_id: string }, ["window_id"]), "DANGEROUS"),
);

export class ToolRegistry {
  private readonly tools = new Map<string, AgentTool>();
  constructor(initial: AgentTool[] = tools) { for (const tool of initial) this.register(tool); }
  register(tool: AgentTool): void { if (this.tools.has(tool.name)) throw new Error(`Tool already registered: ${tool.name}`); this.tools.set(tool.name, tool); }
  registerMany(entries: AgentTool[]): void { for (const tool of entries) this.register(tool); }
  unregister(name: string): void { this.tools.delete(name); }
  unregisterByPrefix(prefix: string): void { for (const name of this.tools.keys()) if (name.startsWith(prefix)) this.tools.delete(name); }
  get(name: string): AgentTool | undefined { return this.tools.get(name); }
  list(): AgentTool[] { return [...this.tools.values()]; }
  definitions(): ToolDefinition[] { return this.list().map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters, riskLevel: tool.definitionRisk })); }
  validate(name: string, value: unknown): { tool: AgentTool; argumentsValue: unknown; risk: AgentRisk } {
    const tool = this.get(name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);
    const argumentsValue = tool.schema.parse(value);
    return { tool, argumentsValue, risk: tool.risk(argumentsValue) };
  }
}

export function createSubagentTools(manager:SubagentManager,parentId:string):AgentTool[]{
 const spawnSchema=z.object({goal:z.string().min(1).max(4000),paths:z.array(z.string().min(1).max(1024)).max(32).default([])});
 const idSchema=z.object({agentId:z.string().min(1).max(128)});
 return [{name:"subagent.spawn",description:"Start an isolated child agent concurrently. Declare every path it may modify.",schema:spawnSchema,parameters:object({goal:string,paths:{type:"array",items:string,maxItems:32}},["goal"]),risk:()=>"SAFE",definitionRisk:"READ",allowedActors:["AGENT"],timeoutMs:5_000,handler:(value)=>manager.spawn({...spawnSchema.parse(value),parentId})},
 {name:"subagent.status",description:"Read child agent status and result.",schema:idSchema,parameters:object({agentId:string},["agentId"]),risk:()=>"SAFE",definitionRisk:"READ",allowedActors:["AGENT"],timeoutMs:1_000,handler:(value)=>Promise.resolve(manager.snapshot(idSchema.parse(value).agentId)??(()=>{throw new Error("Unknown sub-agent")})())},
 {name:"subagent.list",description:"List direct child agents.",schema:z.object({}),parameters:object({},[]),risk:()=>"SAFE",definitionRisk:"READ",allowedActors:["AGENT"],timeoutMs:1_000,handler:()=>Promise.resolve(manager.list(parentId))},
 {name:"subagent.cancel",description:"Cancel a child agent and its descendants.",schema:idSchema,parameters:object({agentId:string},["agentId"]),risk:()=>"MODERATE",definitionRisk:"WRITE",allowedActors:["AGENT"],timeoutMs:10_000,handler:async(value)=>{await manager.cancel(idSchema.parse(value).agentId);return{cancelled:true};}}];
}

export function mutationPath(name: string, value: unknown): string[] {
  const record = value as Record<string, unknown>;
  if (["fs.write", "fs.patch", "fs.create", "fs.delete", "fs.mkdir"].includes(name) && typeof record.path === "string") return [record.path];
  if (["fs.move", "fs.copy"].includes(name)) return [record.from, record.to].filter((item): item is string => typeof item === "string");
  return [];
}

export function summarizeResult(name: string, result: unknown): string {
  if (name === "terminal.exec") {
    const value = result as ExecResult;
    return `${value.success ? "Command passed" : "Command failed"}${value.exitCode === undefined ? "" : ` with exit code ${value.exitCode}`}`;
  }
  const value = result as FilesystemResult;
  if (value.operation === "mutation") return `Changed ${value.path}`;
  if (value.operation === "read") return `Read ${value.metadata.size} bytes`;
  if (value.operation === "list" || value.operation === "glob") return `Found ${value.entries.length} entries`;
  if (value.operation === "search") return `Found ${value.matches.length} matches`;
  if (value.operation === "exists") return value.exists ? "Path exists" : "Path does not exist";
  return `Completed ${name}`;
}
