import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import type { AgentTool, ToolRegistry } from "../../agent/toolRegistry";

const navigate = (url: string) => invoke("browser_navigate", { url });
const snapshot = (pageId?: string) => invoke("browser_snapshot", { pageId });
const screenshot = (pageId?: string) => invoke("browser_screenshot", { pageId });
const click = (pageId: string, selector: string) => invoke("browser_click", { pageId, selector });
const type = (pageId: string, selector: string, text: string) => invoke("browser_type", { pageId, selector, text });
export const browserApi = { navigate, snapshot, screenshot, click, type };

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const str = { type: "string" };
const definitions: AgentTool[] = [
  { name: "browser.navigate", description: "Navigate a managed browser page to an HTTP(S) URL.", schema: z.object({ url: z.string().url() }), parameters: obj({ url: str }, ["url"]), risk: () => "MODERATE", definitionRisk: "WRITE", allowedActors: ["AGENT"], timeoutMs: 45_000, handler: (v) => navigate((v as {url:string}).url) },
  { name: "browser.snapshot", description: "Read accessible text and page observations.", schema: z.object({ pageId: z.string().optional() }), parameters: obj({ pageId: str }), risk: () => "SAFE", definitionRisk: "READ", allowedActors: ["AGENT"], timeoutMs: 20_000, handler: (v) => snapshot((v as {pageId?:string}).pageId) },
  { name: "browser.screenshot", description: "Capture a PNG screenshot of a managed page.", schema: z.object({ pageId: z.string().optional() }), parameters: obj({ pageId: str }), risk: () => "SAFE", definitionRisk: "READ", allowedActors: ["AGENT"], timeoutMs: 30_000, handler: (v) => screenshot((v as {pageId?:string}).pageId) },
  { name: "browser.click", description: "Click an element in a managed browser page.", schema: z.object({ pageId: z.string(), selector: z.string().min(1) }), parameters: obj({ pageId: str, selector: str }, ["pageId","selector"]), risk: () => "MODERATE", definitionRisk: "WRITE", allowedActors: ["AGENT"], timeoutMs: 20_000, handler: (v) => { const a=v as {pageId:string;selector:string}; return click(a.pageId,a.selector); } },
  { name: "browser.type", description: "Fill an input in a managed browser page.", schema: z.object({ pageId: z.string(), selector: z.string().min(1), text: z.string() }), parameters: obj({ pageId: str, selector: str, text: str }, ["pageId","selector","text"]), risk: () => "MODERATE", definitionRisk: "WRITE", allowedActors: ["AGENT"], timeoutMs: 20_000, handler: (v) => { const a=v as {pageId:string;selector:string;text:string}; return type(a.pageId,a.selector,a.text); } },
];
export function registerBrowserTools(registry: ToolRegistry) { for (const tool of definitions) if (!registry.get(tool.name)) registry.register(tool); }
export const tools = definitions;
export default browserApi;
