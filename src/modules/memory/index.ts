import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import type { AgentTool, ToolRegistry } from "../../agent/toolRegistry";

const scope = z.enum(["session", "task", "workspace", "project", "long_term"]);
const storeSchema = z.object({ id: z.string().optional(), scope, workspaceRoot: z.string().optional(), title: z.string().min(1).max(500), content: z.string().min(1).max(200_000), metadata: z.unknown().optional() });
const searchSchema = z.object({ query: z.string().max(2_000), workspaceRoot: z.string().optional(), limit: z.number().int().min(1).max(100).default(10) });
const removeSchema = z.object({ id: z.string().min(1) });
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const string = { type: "string" };

const makeTool = (name: string, schema: z.ZodType, risk: "SAFE" | "MODERATE", parameters: Record<string, unknown>, handler: AgentTool["handler"]): AgentTool => ({
  name, description: name === "memory.search" ? "Search persistent workspace and long-term memory." : name === "memory.store" ? "Store a durable scoped memory." : "Delete a persistent memory entry.",
  schema, parameters, risk: () => risk, definitionRisk: risk === "SAFE" ? "READ" : "WRITE", allowedActors: ["AGENT"], timeoutMs: 30_000, handler,
});

export const tools: AgentTool[] = [
  makeTool("memory.store", storeSchema, "MODERATE", object({ scope: { type: "string", enum: scope.options }, workspaceRoot: string, title: string, content: string, metadata: {} }, ["scope", "title", "content"]), async (value) => {
    const parsed = storeSchema.parse(value); const normalized = { ...parsed, scope: parsed.scope === "workspace" ? "project" : parsed.scope };
    return invoke("memory_store", normalized);
  }),
  makeTool("memory.search", searchSchema, "SAFE", object({ query: string, workspaceRoot: string, limit: { type: "integer" } }, ["query"]), async (value) => {
    const parsed = searchSchema.parse(value);
    if (!parsed.query.trim()) return [];
    return invoke("memory_search", { ...parsed, query: parsed.query.trim() });
  }),
  makeTool("memory.delete", removeSchema, "MODERATE", object({ id: string }, ["id"]), async (value) => invoke("memory_delete", removeSchema.parse(value))),
];

export function registerMemoryTools(registry: ToolRegistry): void { for (const tool of tools) if (!registry.get(tool.name)) registry.register(tool); }

export function createMemoryRetriever(options: { workspaceRoot: string; search?: (input: {query:string;workspaceRoot:string;limit:number}) => unknown }) {
  return async (goal: string) => {
    const search = (query: string) => options.search ? options.search({ query, workspaceRoot: options.workspaceRoot, limit: 8 }) : invoke("memory_search", { query, workspaceRoot: options.workspaceRoot, limit: 8 });
    let results = await search(goal);
    if (!Array.isArray(results) || results.length === 0) {
      const tokens = goal.toLowerCase().split(/[^a-z0-9_]+/u).filter((token) => token.length >= 5 && !["check","always","about","please","policy"].includes(token));
      const batches = await Promise.all(tokens.slice(0, 6).map(search));
      const unique = new Map<string, {id?:string;title:string;content:string;scope:string}>();
      for (const batch of batches) for (const entry of Array.isArray(batch) ? batch : []) unique.set(String((entry as {id?:string}).id ?? JSON.stringify(entry)), entry as {id?:string;title:string;content:string;scope:string});
      results = [...unique.values()];
    }
    return (Array.isArray(results) ? results : []) as Array<{title:string;content:string;scope:string}>;
  };
}

export async function searchMemory(input: {query:string;workspaceRoot?:string;limit?:number}) {
  const parsed=searchSchema.parse(input);
  if(!parsed.query.trim())return [];
  return invoke("memory_search",{...parsed,query:parsed.query.trim()});
}

export async function indexWorkspace(workspaceRoot: string) {
  if (typeof process === "undefined" || !process.versions?.node) {
    throw new Error("Workspace indexing is available through the native backend in the desktop app");
  }
  const fsModule = "node:fs/promises";
  const pathModule = "node:path";
  const [{ readdir, readFile }, path] = await Promise.all([
    import(/* @vite-ignore */ fsModule) as Promise<typeof import("node:fs/promises")>,
    import(/* @vite-ignore */ pathModule) as Promise<typeof import("node:path")>,
  ]);
  const extensions = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".rs", ".py", ".go", ".java", ".md", ".mdx", ".txt", ".json", ".toml", ".yaml", ".yml"]);
  let indexed = 0;
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if ([".git", "node_modules", "dist", "target"].includes(entry.name)) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) { await walk(absolute); continue; }
      if (!entry.isFile() || !extensions.has(path.extname(entry.name).toLowerCase())) continue;
      const content = await readFile(absolute, "utf8");
      if (!content.trim() || content.length > 500_000) continue;
      const relative = path.relative(workspaceRoot, absolute);
      await invoke("memory_store", {
        id: `workspace-index:${workspaceRoot}:${relative}`,
        scope: "workspace",
        workspaceRoot,
        title: relative,
        content,
        metadata: { source: "workspace-index", path: relative },
      });
      indexed += 1;
    }
  };
  await walk(workspaceRoot);
  return { indexed };
}
