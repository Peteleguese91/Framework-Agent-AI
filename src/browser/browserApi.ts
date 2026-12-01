import { invoke } from "@tauri-apps/api/core";
export interface BrowserCapability { available:boolean;engine:string;reason:string|null }
export interface NavigationResult { url:string;title:string;status:number|null }
export interface DomTextResult { url:string;text:string;truncated:boolean }
export interface ScreenshotResult { url:string;mimeType:string;base64:string }
export const browserApi={status:()=>invoke<BrowserCapability>("browser_status"),navigate:(url:string)=>invoke<NavigationResult>("browser_navigate",{url}),domText:()=>invoke<DomTextResult>("browser_dom_text"),screenshot:()=>invoke<ScreenshotResult>("browser_screenshot")};
