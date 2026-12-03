import { useEffect, useRef, useState } from "react";
import { BRAND } from "../../app/branding";
import { KiriLogo } from "../components/KiriLogo";
import { BrowserPanel } from "../../browser/BrowserPanel";
import { useEditorStore } from "../../editor/editorStore";
import { useModelStore } from "../../models/modelStore";
import { SubagentsBrowser } from "../../modules/subagents/SubagentsPanel";
import { VisionPanel } from "../../modules/vision/VisionPanel";
import { useWorkspaceStore } from "../../project/workspaceStore";
import { SystemSettings } from "../components/SystemSettings";
import { useUiStore } from "../state/uiStore";
import { useAgentStore } from "../../agent/agentStore";

type MenuName = "File" | "View" | "Tools" | "System";
interface MenuItem {
  icon: string;
  label: string;
  shortcut?: string;
  disabled?: boolean;
  separator?: boolean;
  action: () => void;
}

const MODES: Array<{ id: "ASK" | "AGENT" | "AUTONOMOUS"; label: string }> = [
  { id: "ASK", label: "Ask" },
  { id: "AGENT", label: "Agent" },
  { id: "AUTONOMOUS", label: "Auto" },
];

export function TopBar() {
  const [activeMenu, setActiveMenu] = useState<MenuName | null>(null);
  const [menuLeft, setMenuLeft] = useState(0);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [visionOpen, setVisionOpen] = useState(false);
  const [subagentsOpen, setSubagentsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const barRef = useRef<HTMLElement>(null);
  const toggleBottomPanel = useUiStore((state) => state.toggleBottomPanel);
  const toggleTheme = useUiStore((state) => state.toggleTheme);
  const layoutMode = useUiStore((state) => state.layoutMode);
  const setLayoutMode = useUiStore((state) => state.setLayoutMode);
  const toggleLayoutMode = useUiStore((state) => state.toggleLayoutMode);
  const choose = useWorkspaceStore((state) => state.choose);
  const hasDirty = useEditorStore((state) => state.tabs.some((tab) => tab.dirty));
  const saveAll = useEditorStore((state) => state.saveAll);
  const { settings, models, connection, runtime, selectModel, openSettings } = useModelStore();
  const { mode, task, setMode } = useAgentStore();
  const taskActive = !!task && !["COMPLETED", "FAILED", "CANCELLED"].includes(task.status);

  const closeModules = () => {
    setBrowserOpen(false);
    setVisionOpen(false);
    setSubagentsOpen(false);
    setSettingsOpen(false);
  };
  const openModule = (name: "browser" | "vision" | "agents" | "settings") => {
    closeModules();
    if (name === "browser") setBrowserOpen(true);
    if (name === "vision") setVisionOpen(true);
    if (name === "agents") setSubagentsOpen(true);
    if (name === "settings") setSettingsOpen(true);
    setActiveMenu(null);
  };
  const openBottom = (tab: "changes" | "review") => {
    useUiStore.getState().openBottomPanel(tab);
    setActiveMenu(null);
  };
  const openProject = () => {
    setActiveMenu(null);
    if (hasDirty) window.alert("Save or close modified files before changing workspace.");
    else void choose();
  };
  const toggleMenu = (name: MenuName, element: HTMLElement) => {
    setMenuLeft(element.getBoundingClientRect().left);
    setActiveMenu(activeMenu === name ? null : name);
  };

  useEffect(() => {
    const click = (event: MouseEvent) => {
      if (!barRef.current?.contains(event.target as Node)) setActiveMenu(null);
    };
    window.addEventListener("mousedown", click);
    return () => window.removeEventListener("mousedown", click);
  }, []);

  useEffect(() => {
    const open = browserOpen || visionOpen || subagentsOpen || settingsOpen;
    document.body.classList.toggle("module-modal-open", open);
    return () => document.body.classList.remove("module-modal-open");
  }, [browserOpen, visionOpen, subagentsOpen, settingsOpen]);

  const agentUnavailable = settings.provider === "gravityforge-local" && runtime?.capabilities?.agentMode === false;
  const menus: Record<MenuName, MenuItem[]> = {
    File: [
      { icon: "📂", label: "Open Project…", shortcut: "Ctrl+O", action: openProject },
      { icon: "💾", label: "Save All", shortcut: "Ctrl+Shift+S", disabled: !hasDirty, action: () => { void saveAll(); setActiveMenu(null); } },
    ],
    View: [
      { icon: "💬", label: layoutMode === "chat" ? "Switch to IDE View" : "Full Chat Only", shortcut: "Ctrl+Shift+L", action: () => { toggleLayoutMode(); setActiveMenu(null); } },
      { icon: "⌘", label: "Terminal", shortcut: "Ctrl+`", separator: true, action: () => { setLayoutMode("ide"); toggleBottomPanel(); setActiveMenu(null); } },
      { icon: "⌥", label: "Git Changes", action: () => openBottom("changes") },
      { icon: "⇄", label: "Diff Review", action: () => openBottom("review") },
      { icon: "◐", label: "Toggle Theme", separator: true, action: () => { toggleTheme(); setActiveMenu(null); } },
    ],
    Tools: [
      { icon: "🌐", label: "Browser", action: () => openModule("browser") },
      { icon: "👁", label: "Vision & OCR", action: () => openModule("vision") },
      { icon: "⚡", label: "Sub-agents", action: () => openModule("agents") },
      { icon: "🧠", label: "Memory & MCP…", separator: true, action: () => openModule("settings") },
    ],
    System: [
      { icon: "🎛", label: "Control Center…", action: () => openModule("settings") },
      { icon: "⚙", label: "Model Runtime…", action: () => { setActiveMenu(null); openSettings(); } },
    ],
  };

  return (
    <header className="top-bar app-menubar" ref={barRef}>
      <div className="command-brand compact-brand">
        <div className="brand-mark" aria-label={BRAND.name}><KiriLogo size={25} /></div>
        <strong>KIRI</strong>
      </div>
      <nav className="desktop-menu" aria-label="Application menu">
        {(Object.keys(menus) as MenuName[]).map((name) => (
          <div className="menu-root" key={name}>
            <button
              className={activeMenu === name ? "menu-title active" : "menu-title"}
              aria-haspopup="menu"
              aria-expanded={activeMenu === name}
              onClick={(event) => toggleMenu(name, event.currentTarget)}
            >
              {name}
            </button>
            {activeMenu === name ? (
              <div className="menu-dropdown" style={{ left: menuLeft }} role="menu" aria-label={`${name} menu`}>
                {menus[name].map((item) => (
                  <button
                    key={item.label}
                    role="menuitem"
                    className={item.separator ? "menu-item separated" : "menu-item"}
                    disabled={item.disabled}
                    onClick={item.action}
                  >
                    <span className="menu-item-label">
                      <i className="menu-item-icon" aria-hidden="true">{item.icon}</i>
                      {item.label}
                    </span>
                    {item.shortcut ? <kbd>{item.shortcut}</kbd> : null}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ))}
      </nav>
      <div className="top-spacer" />
      <div className="compact-runtime" title={`Model: ${connection}`}>
        <span className={`model-status ${connection}`} />
        <select value={settings.model} onChange={(event) => selectModel(event.target.value)} aria-label="Model provider">
          <option value="">No model</option>
          {settings.model && !models.some((model) => model.id === settings.model) ? (
            <option value={settings.model}>{settings.model}</option>
          ) : null}
          {models.map((model) => (
            <option key={model.id} value={model.id}>{model.id}</option>
          ))}
        </select>
      </div>
      <div className="layout-mode segmented-mode" role="group" aria-label="Workspace layout">
        <button
          type="button"
          className={layoutMode === "ide" ? "mode-active" : undefined}
          aria-pressed={layoutMode === "ide"}
          title="IDE Workspace"
          onClick={() => setLayoutMode("ide")}
        >
          IDE
        </button>
        <button
          type="button"
          className={layoutMode === "chat" ? "mode-active" : undefined}
          aria-pressed={layoutMode === "chat"}
          title="Full Chat Only (Ctrl+Shift+L)"
          onClick={() => setLayoutMode("chat")}
        >
          Chat
        </button>
      </div>
      <div className="agent-mode segmented-mode" role="group" aria-label="Agent mode">
        {MODES.map((item) => {
          const disabled = taskActive || (item.id !== "ASK" && agentUnavailable);
          const active = mode === item.id;
          return (
            <button
              key={item.id}
              type="button"
              data-mode={item.id.toLowerCase()}
              className={active ? "mode-active" : undefined}
              disabled={disabled}
              aria-pressed={active}
              onClick={() => setMode(item.id)}
            >
              {item.label}
            </button>
          );
        })}
      </div>
      <button className="settings-trigger" aria-label="System settings" title="System settings" onClick={() => openModule("settings")}>
        <span>⚙</span>
        <i />
      </button>
      {browserOpen ? <BrowserPanel onClose={() => setBrowserOpen(false)} /> : null}
      {visionOpen ? <VisionPanel onClose={() => setVisionOpen(false)} /> : null}
      {subagentsOpen ? <SubagentsBrowser onClose={() => setSubagentsOpen(false)} /> : null}
      {settingsOpen ? <SystemSettings onClose={() => setSettingsOpen(false)} /> : null}
    </header>
  );
}
