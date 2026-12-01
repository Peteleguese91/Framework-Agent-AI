import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
export const mcpConfigSchema=z.object({endpoint:z.string().url().refine((raw)=>{const url=new URL(raw);return url.protocol==="https:"||(url.protocol==="http:"&&["localhost","127.0.0.1","[::1]"].includes(url.hostname));},"Use HTTPS or loopback HTTP")});
export type McpConfig=z.infer<typeof mcpConfigSchema>;
export interface McpTool{name:string;description:string;inputSchema:Record<string,unknown>}
export const mcpApi={
 listTools:(config:McpConfig)=>invoke<McpTool[]>("mcp_list_tools",{config:mcpConfigSchema.parse(config)}),
 callTool:(config:McpConfig,name:string,argumentsValue:unknown)=>invoke<unknown>("mcp_call_tool",{config:mcpConfigSchema.parse(config),name,arguments:argumentsValue}),
};
