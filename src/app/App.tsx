import { lazy, Suspense, useEffect } from "react";
import { AgentPanel } from "../agent/AgentPanel";
import { useAgentStore } from "../agent/agentStore";
import { ProjectExplorer } from "../project/ProjectExplorer";
import { BottomPanel } from "../terminal/BottomPanel";
import { useTerminalStore } from "../terminal/terminalStore";
import { TopBar } from "../ui/layout/TopBar";
import { useUiStore } from "../ui/state/uiStore";
import { useWorkspaceStore } from "../project/workspaceStore";
import { ModelSettings } from "../models/ModelSettings";
import { useModelStore } from "../models/modelStore";
import { useComputerStore } from "../computer/computerStore";
import { useVoiceStore } from "../voice/voiceStore";
import { matchesVoiceShortcut } from "../voice/shortcut";
import { JarvisCore } from "../ui/components/JarvisCore";
import { MiniKiriScanner } from "../ui/components/MiniKiriScanner";
import { isDesktopRuntime } from "../platform/runtime";

const EditorSurface = lazy(async () => {
  await import("../editor/monaco");
  const module = await import("../editor/EditorSurface");
  return { default: module.EditorSurface };
});

export function App() {
  const bottomPanelOpen = useUiStore((state) => state.bottomPanelOpen);
  const layoutMode = useUiStore((state) => state.layoutMode);
  const initialize = useWorkspaceStore((state) => state.initialize);
  useEffect(() => { void initialize(); }, [initialize]);
  useEffect(() => {
    void useVoiceStore.getState().initialize();
    if (!isDesktopRuntime()) return;
    void useTerminalStore.getState().initialize();
    void useModelStore.getState().initialize();
    void useAgentStore.getState().initialize();
    void useComputerStore.getState().initialize();
    return () => { void useVoiceStore.getState().disable(); };
  }, []);
  useEffect(() => {
    let held = false;
    const editable = (target: EventTarget | null) => target instanceof HTMLElement && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
    const down = (event: KeyboardEvent) => { const voice = useVoiceStore.getState(); if (held || editable(event.target) || !voice.settings.enabled || !matchesVoiceShortcut(event, voice.settings.shortcut)) return; event.preventDefault(); held = true; void voice.beginPushToTalk(); };
    const up = (event: KeyboardEvent) => { const voice = useVoiceStore.getState(); if (!held || !matchesVoiceShortcut(event, voice.settings.shortcut)) return; event.preventDefault(); held = false; void voice.endPushToTalk(); };
    window.addEventListener("keydown", down); window.addEventListener("keyup", up);
    return () => { window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); };
  }, []);
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.code !== "Backquote") return;
      event.preventDefault();
      if (event.shiftKey) {
        const workspace = useWorkspaceStore.getState().workspace;
        if (workspace) {
          if (!useUiStore.getState().bottomPanelOpen) useUiStore.getState().toggleBottomPanel();
          void useTerminalStore.getState().create(workspace.root);
        }
      } else {
        useUiStore.getState().toggleBottomPanel();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "l") {
        event.preventDefault();
        useUiStore.getState().toggleLayoutMode();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  return (
    <main className="app-shell">
      <TopBar />
      <section
        className={`workspace${layoutMode === "chat" ? " workspace-chat-only" : ""}`}
        aria-label="Development workspace"
      >
        {layoutMode === "ide" ? <ProjectExplorer /> : null}
        {layoutMode === "ide" ? (
          <section className={"workbench" + (bottomPanelOpen ? "" : " bottom-closed")}>
            <Suspense fallback={<div className="editor-surface" aria-label="Loading editor"><div className="editor-tabs"><span className="editor-tab active">Welcome</span></div><JarvisCore /></div>}>
              <EditorSurface />
            </Suspense>
            {bottomPanelOpen ? <BottomPanel /> : null}
          </section>
        ) : null}
        <AgentPanel />
      </section>
      <footer className="status-bar">
        <span>Local workspace</span>
        <span className="status-spacer" />
        <span>UTF-8</span>
        <span>Ln 1, Col 1</span>
      </footer>
      <ModelSettings />
      <MiniKiriScanner />
    </main>
  );
}
