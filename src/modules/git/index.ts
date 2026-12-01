import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import type { AgentTool, ToolRegistry } from "../../agent/toolRegistry";
import type { AgentRisk } from "../../agent/types";

const workspaceRoot = z.string().optional();
const paths = z.array(z.string().min(1)).min(1).max(200);
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const string = { type: "string" };

function tool(name: string, description: string, schema: z.ZodType, command: string, risk: AgentRisk, parameters: Record<string, unknown>): AgentTool {
  return {
    name, description, schema, parameters, allowedActors: ["AGENT"], timeoutMs: 120_000,
    definitionRisk: risk === "SAFE" ? "READ" : risk === "MODERATE" ? "WRITE" : "DANGEROUS",
    risk: () => risk,
    handler: async (value) => invoke(command, schema.parse(value) as Record<string, unknown>),
  };
}

export const tools: AgentTool[] = [
  tool("git.status", "Read repository working-tree status.", z.object({ workspaceRoot }), "git_status", "SAFE", object({ workspaceRoot: string })),
  tool("git.diff", "Read a staged or unstaged diff.", z.object({ path: z.string().optional(), staged: z.boolean().default(false), workspaceRoot }), "git_diff", "SAFE", object({ path: string, staged: { type: "boolean" }, workspaceRoot: string })),
  tool("git.stage", "Stage workspace files.", z.object({ paths, workspaceRoot }), "git_stage", "MODERATE", object({ paths: { type: "array", items: string }, workspaceRoot: string }, ["paths"])),
  tool("git.unstage", "Remove workspace files from the index.", z.object({ paths, workspaceRoot }), "git_unstage", "MODERATE", object({ paths: { type: "array", items: string }, workspaceRoot: string }, ["paths"])),
  tool("git.commit", "Create a commit from the staged index.", z.object({ message: z.string().min(1).max(10_000), workspaceRoot }), "git_commit", "MODERATE", object({ message: string, workspaceRoot: string }, ["message"])),
  tool("git.branches", "List local branches and the active branch.", z.object({ workspaceRoot }), "git_branches", "SAFE", object({ workspaceRoot: string })),
  tool("git.checkout", "Switch branches, optionally creating one.", z.object({ name: z.string().min(1).max(255), create: z.boolean().default(false), workspaceRoot }), "git_checkout", "MODERATE", object({ name: string, create: { type: "boolean" }, workspaceRoot: string }, ["name"])),
  tool("git.log", "Read recent commit history.", z.object({ limit: z.number().int().min(1).max(200).default(20), workspaceRoot }), "git_log", "SAFE", object({ limit: { type: "integer" }, workspaceRoot: string })),
  tool("git.push", "Push commits to a configured remote.", z.object({ remote: z.string().default("origin"), branch: z.string().optional(), force: z.boolean().default(false), workspaceRoot }), "git_push", "MODERATE", object({ remote: string, branch: string, force: { type: "boolean" }, workspaceRoot: string })),
  tool("git.pull", "Pull commits from a configured remote.", z.object({ remote: z.string().default("origin"), branch: z.string().optional(), workspaceRoot }), "git_pull", "MODERATE", object({ remote: string, branch: string, workspaceRoot: string })),
];

// Force-push is elevated dynamically while ordinary push remains an approved write.
tools.find((entry) => entry.name === "git.push")!.risk = (value) => (value as { force?: boolean }).force ? "DANGEROUS" : "MODERATE";
tools.find((entry) => entry.name === "git.push")!.handler = async (value, context) => {
  const parsed = z.object({ remote: z.string().default("origin"), branch: z.string().optional(), force: z.boolean().default(false), workspaceRoot }).parse(value);
  if (parsed.force && !context.approved) throw new Error("Dangerous force push requires explicit approval");
  return invoke("git_push", parsed);
};
tools.find((entry) => entry.name === "git.checkout")!.handler = async (value) => {
  const parsed = z.object({ name: z.string(), create: z.boolean().default(false), workspaceRoot }).parse(value);
  return invoke(parsed.create ? "git_create_branch" : "git_checkout", parsed);
};

export function registerGitTools(registry: ToolRegistry): void {
  for (const entry of tools) if (!registry.get(entry.name)) registry.register(entry);
}

for (const name of ["git.stage", "git.unstage"] as const) {
  tools.find((entry) => entry.name === name)!.handler = async (value) => {
    const parsed = z.object({ paths, workspaceRoot }).parse(value);
    let result: unknown = null;
    for (const path of parsed.paths) result = await invoke(name === "git.stage" ? "git_stage" : "git_unstage", { path });
    return result;
  };
}
