import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import type { AgentTool, ToolRegistry } from "../../agent/toolRegistry";

export interface PreparedImage { width: number; height: number; mimeType: string; base64DataUrl: string; dataUrl: string }

function inspect(bytes: Uint8Array): { width: number; height: number; mimeType: string } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return { width: view.getUint32(16), height: view.getUint32(20), mimeType: "image/png" };
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let pos = 2;
    while (pos + 9 < bytes.length) {
      if (bytes[pos] !== 0xff) { pos += 1; continue; }
      const marker = bytes[pos + 1];
      const length = view.getUint16(pos + 2);
      if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)) {
        return { width: view.getUint16(pos + 7), height: view.getUint16(pos + 5), mimeType: "image/jpeg" };
      }
      pos += 2 + length;
    }
  }
  if (String.fromCharCode(...bytes.slice(0,4)) === "RIFF" && String.fromCharCode(...bytes.slice(8,12)) === "WEBP") {
    const kind = String.fromCharCode(...bytes.slice(12,16));
    if (kind === "VP8X") return { width: 1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16), height: 1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16), mimeType: "image/webp" };
    if (kind === "VP8 ") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff, mimeType: "image/webp" };
    if (kind === "VP8L") { const bits = view.getUint32(21, true); return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, mimeType: "image/webp" }; }
  }
  throw new Error("Unsupported image format");
}

function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let binary = ""; for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function confinedPath(path: string, workspaceRoot?: string): Promise<string> {
  if (!workspaceRoot || typeof process === "undefined" || !process.versions?.node) return path;
  const pathModule = "node:path";
  const fsModule = "node:fs/promises";
  const [pathApi, fsApi] = await Promise.all([
    import(/* @vite-ignore */ pathModule) as Promise<typeof import("node:path")>,
    import(/* @vite-ignore */ fsModule) as Promise<typeof import("node:fs/promises")>,
  ]);
  const root = await fsApi.realpath(workspaceRoot);
  const candidate = pathApi.resolve(root, path);
  const lexical = pathApi.relative(root, candidate);
  if (lexical === ".." || lexical.startsWith(`..${pathApi.isAbsolute(lexical) ? "" : "/"}`) || pathApi.isAbsolute(lexical)) {
    throw new Error("Invalid image path: path escapes the workspace");
  }
  const target = await fsApi.realpath(candidate);
  const resolvedRelative = pathApi.relative(root, target);
  if (resolvedRelative === ".." || resolvedRelative.startsWith("../") || pathApi.isAbsolute(resolvedRelative)) {
    throw new Error("Invalid image path: symlink resolves outside the workspace");
  }
  return target;
}

export async function prepareImage(path: string): Promise<PreparedImage> {
  let bytes: Uint8Array;
  if (typeof process !== "undefined" && process.versions?.node) {
    const moduleName = "node:fs/promises";
    const fs = await import(/* @vite-ignore */ moduleName) as { readFile(path: string): Promise<Uint8Array> };
    bytes = await fs.readFile(path);
  } else {
    const data = await invoke<number[]>("vision_read_image", { path });
    bytes = Uint8Array.from(data);
  }
  const metadata = inspect(bytes);
  const dataUrl = `data:${metadata.mimeType};base64,${toBase64(bytes)}`;
  return { ...metadata, base64DataUrl: dataUrl, dataUrl };
}

export async function ocr(path: string, workspaceRoot?: string, language?: string) {
  if (typeof process !== "undefined" && process.versions?.node) {
    const fullPath = await confinedPath(path, workspaceRoot);
    const moduleName = "node:child_process";
    const { execFile } = await import(/* @vite-ignore */ moduleName) as typeof import("node:child_process");
    const tsv = await new Promise<string>((resolve, reject) => execFile("tesseract", [fullPath, "stdout", ...(language ? ["-l", language] : []), "tsv"], { maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => error ? reject(error instanceof Error?error:new Error("Tesseract execution failed")) : resolve(stdout)));
    const blocks = tsv.split("\n").slice(1).map((line) => line.split("\t")).filter((columns) => columns.length >= 12 && columns[11]?.trim() && Number(columns[10]) >= 0).map((columns) => ({
      text: columns[11].trim(), confidence: Number(columns[10]) / 100,
      bbox: { x: Number(columns[6]), y: Number(columns[7]), width: Number(columns[8]), height: Number(columns[9]) },
    })).sort((a,b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
    const confidence = blocks.length ? blocks.reduce((sum, block) => sum + block.confidence, 0) / blocks.length : 0;
    return { text: blocks.map((block) => block.text).join(" "), confidence, blocks };
  }
  return invoke("vision_ocr", { path, relativePath: path, workspaceRoot, language });
}

export async function analyze(args: { path: string; prompt?: string; workspaceRoot?: string; providerBaseUrl?: string; model?: string }) {
  const fullPath = await confinedPath(args.path, args.workspaceRoot);
  let image = await prepareImage(fullPath);
  if (Math.max(image.width, image.height) > 2048 && typeof process !== "undefined" && process.versions?.node) {
    const moduleName = "node:child_process";
    const { execFile } = await import(/* @vite-ignore */ moduleName) as typeof import("node:child_process");
    const resized = await new Promise<Uint8Array>((resolve, reject) => {
      execFile("convert", [fullPath, "-resize", "2048x2048>", "png:-"], { encoding: "buffer", maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
        if (error) reject(new Error(`Image downscale failed: ${error.message}`));
        else resolve(new Uint8Array(stdout));
      });
    });
    const metadata = inspect(resized);
    const dataUrl = `data:${metadata.mimeType};base64,${toBase64(resized)}`;
    image = { ...metadata, base64DataUrl: dataUrl, dataUrl };
  }
  if (!args.providerBaseUrl) return invoke("vision_analyze", { ...args, base64DataUrl: image.base64DataUrl });
  const response = await fetch(`${args.providerBaseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: args.model ?? "vision", messages: [{ role: "user", content: [{ type: "text", text: args.prompt ?? "Analyze this image" }, { type: "image_url", image_url: { url: image.base64DataUrl } }] }] }),
  });
  if (!response.ok) throw new Error(`Vision provider failed (${response.status})`);
  const body = await response.json() as { choices?: Array<{message?: {content?: string}}> };
  return { summary: body.choices?.[0]?.message?.content ?? "", model: args.model ?? "vision" };
}

const str = { type: "string" };
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const ocrSchema = z.object({ path: z.string().min(1), workspaceRoot: z.string().optional(), language: z.string().optional() });
const analyzeSchema = z.object({ path: z.string().min(1), prompt: z.string().optional(), workspaceRoot: z.string().optional(), providerBaseUrl: z.string().url().optional(), model: z.string().optional() });
const definitions: AgentTool[] = [
  { name: "vision.ocr", description: "Extract structured text and bounding boxes from a workspace image.", schema: ocrSchema, parameters: obj({ path:str, workspaceRoot:str, language:str }, ["path"]), risk:()=>"SAFE", definitionRisk:"READ", allowedActors:["AGENT"], timeoutMs:60_000, handler:(v)=>{const a=ocrSchema.parse(v);return ocr(a.path,a.workspaceRoot,a.language);} },
  { name: "vision.analyze", description: "Analyze a workspace image with a multimodal model.", schema: analyzeSchema, parameters: obj({ path:str,prompt:str,workspaceRoot:str,providerBaseUrl:str,model:str },["path"]), risk:()=>"SAFE", definitionRisk:"READ", allowedActors:["AGENT"], timeoutMs:120_000, handler:(v)=>analyze(analyzeSchema.parse(v)) },
];
export function registerVisionTools(registry: ToolRegistry) {
  // Replace the generic IPC placeholders installed by the base registry. The
  // module owns these names and provides the Node-capable implementations used
  // by the desktop runtime, tests and sidecar workflows.
  for (const tool of definitions) {
    registry.unregister(tool.name);
    registry.register(tool);
  }
}
export const tools = definitions;
export const visionApi = { prepareImage, ocr, analyze };
export default visionApi;
