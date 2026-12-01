type TauriGlobals = typeof globalThis & {
  isTauri?: boolean;
  __TAURI_INTERNALS__?: { invoke?: unknown; transformCallback?: unknown };
};

export function isDesktopRuntime(): boolean {
  const runtime = globalThis as TauriGlobals;
  return runtime.isTauri === true || typeof runtime.__TAURI_INTERNALS__?.invoke === "function";
}
