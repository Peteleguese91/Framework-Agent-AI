import { z } from "zod";
import type { AgentTool, ToolRegistry } from "../../agent/toolRegistry";

interface McpDescription { name: string; description?: string; inputSchema?: Record<string, unknown> }
interface ConnectOptions { id: string; url?: string; transport: "http"|"stdio"; registry: ToolRegistry; timeoutMs?: number; command?:string; args?:string[] }

async function rpc(url: string, method: string, params: unknown, timeoutMs=30_000): Promise<unknown> {
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(new Error(`MCP request timed out after ${timeoutMs} ms`)),timeoutMs);
  let response:Response;
  try{response=await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method, params }),signal:controller.signal });}
  catch(error){if(controller.signal.aborted)throw new Error(`MCP request timed out after ${timeoutMs} ms`);throw error;}
  finally{clearTimeout(timer);}
  if (!response.ok) throw new Error(`MCP server returned HTTP ${response.status}`);
  const payload = await response.json() as { result?: unknown; error?: {message?:string} };
  if (payload.error) throw new Error(payload.error.message ?? "MCP request failed");
  return payload.result;
}

const safeId = (value: string) => value.toLowerCase().replace(/[^a-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 20);
const safeToolName = (server: string, tool: string) => `mcp.${safeId(server)}.${tool.replace(/[^a-zA-Z0-9_.-]+/gu, "_")}`.slice(0, 64);

export async function connectMcpServer(options: ConnectOptions) {
  if(options.transport==="stdio"){
    if(!options.command)throw new Error("MCP stdio command is required");
    const client=await connectStdioMcp({id:options.id,transport:"stdio",command:options.command,args:options.args});
    const descriptions=await client.listTools() as McpDescription[];
    const registered:AgentTool[]=descriptions.map((description)=>({name:safeToolName(options.id,description.name),description:description.description??description.name,schema:z.record(z.string(),z.unknown()),parameters:description.inputSchema??{type:"object",additionalProperties:true},risk:()=>"MODERATE",definitionRisk:"WRITE",allowedActors:["AGENT"],timeoutMs:options.timeoutMs??30_000,handler:(argumentsValue)=>client.callTool(description.name,argumentsValue)}));
    options.registry.unregisterByPrefix(`mcp.${safeId(options.id)}.`);options.registry.registerMany(registered);
    return {...client,tools:registered,close:async()=>{options.registry.unregisterByPrefix(`mcp.${safeId(options.id)}.`);await client.close();}};
  }
  if(!options.url)throw new Error("MCP HTTP URL is required");
  const url = new URL(options.url);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) throw new Error("MCP requires HTTPS or loopback HTTP");
  const timeoutMs=options.timeoutMs??30_000;
  const result = await rpc(url.href, "tools/list", {},timeoutMs) as { tools?: McpDescription[] };
  const registered: AgentTool[] = (result.tools ?? []).map((description) => ({
    name: safeToolName(options.id, description.name), description: description.description ?? description.name,
    schema: z.record(z.string(), z.unknown()), parameters: description.inputSchema ?? { type: "object", additionalProperties: true },
    risk: () => "MODERATE", definitionRisk: "WRITE", allowedActors: ["AGENT"], timeoutMs: 30_000,
    handler: async (argumentsValue) => {
      const result=await rpc(url.href, "tools/call", { name: description.name, arguments: argumentsValue },timeoutMs);
      if(result&&typeof result==="object"&&(result as {isError?:boolean}).isError)throw new Error(`MCP tool ${description.name} failed: ${JSON.stringify(result)}`);
      return result;
    },
  }));
  options.registry.unregisterByPrefix(`mcp.${safeId(options.id)}.`);
  options.registry.registerMany(registered);
  return { tools: registered, close: () => options.registry.unregisterByPrefix(`mcp.${safeId(options.id)}.`) };
}

export const connectHttpServer = connectMcpServer;

interface StdioOptions { id: string; transport: "stdio"; command: string; args?: string[] }
export async function connectStdioMcp(options: StdioOptions) {
  const [{ spawn }, readline] = await Promise.all([import("node:child_process"), import("node:readline")]);
  const child = spawn(options.command, options.args ?? [], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = readline.createInterface({ input: child.stdout });
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let closed = false;
  lines.on("line", (line) => {
    try {
      const payload = JSON.parse(line) as { id?: number; result?: unknown; error?: {message?:string} };
      if (typeof payload.id !== "number") return;
      const waiter = pending.get(payload.id); if (!waiter) return; pending.delete(payload.id);
      if (payload.error) waiter.reject(new Error(payload.error.message ?? "MCP stdio error")); else waiter.resolve(payload.result);
    } catch { /* Ignore non-protocol diagnostic output. */ }
  });
  const request = (method: string, params: unknown = {}) => new Promise<unknown>((resolve, reject) => {
    const id = nextId++; pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  child.once("exit", () => { for (const waiter of pending.values()) waiter.reject(new Error("MCP stdio process exited")); pending.clear(); });
  await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "GravityForge", version: "1.0.0" } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
  return {
    pid: child.pid,
    listTools: async () => (await request("tools/list") as {tools?:unknown[]}).tools ?? [],
    callTool: (name: string, argumentsValue: unknown) => request("tools/call", { name, arguments: argumentsValue }),
    listResources: async () => (await request("resources/list") as {resources?:unknown[]}).resources ?? [],
    readResource: (uri: string) => request("resources/read", { uri }),
    close: async () => {
      if (closed) return;
      closed = true; lines.close(); child.stdin.end();
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM"); await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    },
  };
}

const manifestSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/u), version: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u),
  compatibleVersion: z.string().min(1), permissions: z.array(z.string()).default([]),
  mcpServer: z.object({ id: z.string().min(1), transport: z.enum(["http", "stdio"]), url: z.string().url().optional(), command: z.string().optional() }),
});
export function validatePluginManifest(value: unknown) { const parsed = manifestSchema.safeParse(value); return parsed.success ? { valid: true, manifest: parsed.data } : { valid: false, errors: parsed.error.issues.map((issue) => issue.message) }; }

export function registerMcpTools(registry: ToolRegistry): void { void registry; /* Dynamic MCP tools are registered after connecting. */ }
