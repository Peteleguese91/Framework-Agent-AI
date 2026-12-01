import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { useWorkspaceStore } from "../project/workspaceStore";
import { sqliteClient } from "../storage";
import { useTerminalStore, subscribeTerminalOutput, terminalOutput, clearTerminalOutput } from "./terminalStore";
import type { TerminalInfo } from "./types";
import { ChangesPanel } from "../git/ChangesPanel";
import { useGitStore } from "../git/gitStore";
import { DiffReviewPanel } from "../modules/diff/DiffReviewPanel";
import { useUiStore } from "../ui/state/uiStore";

const SHELL_KEY = "gravityforge.terminal.shell";
const FONT_SIZE_KEY = "gravityforge.terminal.fontSize";
const SCROLLBACK_KEY = "gravityforge.terminal.scrollback";
const CURSOR_STYLE_KEY = "gravityforge.terminal.cursorStyle";

function clampNumber(raw: unknown, fallback: number, min: number, max: number): number {
  const value = typeof raw === "number"
    ? raw
    : typeof raw === "string" && raw.trim() !== ""
      ? Number(raw)
      : Number.NaN;
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

function TerminalView({
  terminal,
  fontSize,
  scrollback,
  cursorStyle,
  clearSignal,
}: {
  terminal: TerminalInfo;
  fontSize: number;
  scrollback: number;
  cursorStyle: "block" | "underline" | "bar";
  clearSignal: number;
}) {
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<Terminal | null>(null);
  const lastClear = useRef(clearSignal);
  const store = useTerminalStore;
  useEffect(() => {
    if (!host.current) return;
    const xterm = new Terminal({
      cursorBlink: true,
      cursorStyle,
      fontSize,
      scrollback,
      convertEol: false,
      theme: { background: "#0a0c0f", foreground: "#d7dbe4" },
    });
    const fit = new FitAddon();
    xterm.loadAddon(fit);
    xterm.open(host.current);
    instance.current = xterm;
    for (const chunk of terminalOutput(terminal.id)) xterm.write(chunk);
    const unsubscribe = subscribeTerminalOutput(terminal.id, (data) => xterm.write(data));
    const dataSubscription = xterm.onData((data) => {
      void store.getState().write(terminal.id, new TextEncoder().encode(data));
    });
    const observer = new ResizeObserver(() => {
      fit.fit();
      if (xterm.cols > 0 && xterm.rows > 0) {
        void store.getState().resize(terminal.id, xterm.cols, xterm.rows);
      }
    });
    observer.observe(host.current);
    fit.fit();
    void store.getState().resize(terminal.id, xterm.cols, xterm.rows);
    xterm.focus();
    return () => {
      observer.disconnect();
      dataSubscription.dispose();
      unsubscribe();
      instance.current = null;
      xterm.dispose();
    };
  }, [terminal.id, fontSize, scrollback, cursorStyle, store]);
  useEffect(() => {
    if (clearSignal !== lastClear.current) instance.current?.clear();
    lastClear.current = clearSignal;
  }, [clearSignal]);
  return <div ref={host} className="terminal-host" aria-label={"Terminal " + terminal.id} />;
}

export function BottomPanel() {
  const workspace = useWorkspaceStore((state) => state.workspace);
  const { terminals, activeId, error, create, activate, interrupt, kill, close, clearError } = useTerminalStore();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [shell, setShell] = useState("");
  const [fontSize, setFontSize] = useState(13);
  const [scrollback, setScrollback] = useState(5000);
  const [cursorStyle, setCursorStyle] = useState<"block" | "underline" | "bar">("block");
  const [clearSignal, setClearSignal] = useState(0);
  const activeTab = useUiStore((state) => state.bottomPanelTab);
  const setActiveTab = (tab: "terminal" | "changes" | "review") => useUiStore.setState({ bottomPanelTab: tab });
  const changeCount = useGitStore((state) => state.changes.length);
  useEffect(() => { if (changeCount > 0 && activeTab === "terminal") setActiveTab("changes"); }, [changeCount, activeTab]);
  const dirtyFieldsRef = useRef(new Set<string>());
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      sqliteClient.getSetting<unknown>(SHELL_KEY),
      sqliteClient.getSetting<unknown>(FONT_SIZE_KEY),
      sqliteClient.getSetting<unknown>(SCROLLBACK_KEY),
      sqliteClient.getSetting<unknown>(CURSOR_STYLE_KEY),
    ])
      .then(([savedShell, savedFontSize, savedScrollback, savedCursor]) => {
        if (cancelled) return;
        if (!dirtyFieldsRef.current.has("shell") && typeof savedShell === "string") {
          setShell(savedShell);
        }
        if (!dirtyFieldsRef.current.has("fontSize") && savedFontSize !== null) {
          setFontSize(clampNumber(savedFontSize, 13, 9, 32));
        }
        if (!dirtyFieldsRef.current.has("scrollback") && savedScrollback !== null) {
          setScrollback(clampNumber(savedScrollback, 5000, 100, 50000));
        }
        if (
          !dirtyFieldsRef.current.has("cursorStyle") &&
          (savedCursor === "block" || savedCursor === "underline" || savedCursor === "bar")
        ) {
          setCursorStyle(savedCursor);
        }
      })
      .catch(() => {
        /* Keep default terminal preferences when storage read fails. */
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const active = terminals.find((terminal) => terminal.id === activeId);
  return (
    <section className="bottom-panel" aria-label="Terminal panel">
      <nav className="bottom-tabs" aria-label="Bottom panel">
        <button className={activeTab === "terminal" ? "active" : ""} onClick={() => setActiveTab("terminal")}>TERMINAL</button>
        <button aria-label="Git changes" className={activeTab === "changes" ? "active" : ""} onClick={() => setActiveTab("changes")}>GIT CHANGES <span className="badge">{changeCount}</span></button>
        <button aria-label="Diff review changes" className={activeTab === "review" ? "active" : ""} onClick={() => setActiveTab("review")}>DIFF REVIEW</button>
      </nav>
      {activeTab === "changes" ? <ChangesPanel /> : activeTab === "review" ? <DiffReviewPanel /> : <><div className="terminal-toolbar">
        <div className="terminal-session-tabs">
          {terminals.map((terminal, index) => (
            <button
              key={terminal.id}
              className={terminal.id === activeId ? "selected" : ""}
              onClick={() => activate(terminal.id)}
              title={terminal.cwd}
            >
              Terminal {index + 1}{terminal.status === "exited" ? " • exited" : ""}
            </button>
          ))}
        </div>
        <button onClick={() => workspace && void create(workspace.root)} disabled={!workspace} title="New Terminal">New</button>
        <button onClick={() => active && void interrupt(active.id)} disabled={!active || active.status !== "running"} title="Interrupt (Ctrl+C)">Interrupt</button>
        <button onClick={() => active && void kill(active.id)} disabled={!active || active.status !== "running"} title="Kill process tree">Kill</button>
        <button onClick={() => active && void close(active.id)} disabled={!active} title="Close Terminal">Close</button>
        <button onClick={() => { if (active) clearTerminalOutput(active.id); setClearSignal((value) => value + 1); }} disabled={!active} title="Clear display">Clear</button>
        <button onClick={() => setSettingsOpen((value) => !value)} title="Terminal settings">Settings</button>
      </div>
      {settingsOpen ? (
        <div className="terminal-settings">
          <label>Shell <input value={shell} onChange={(event) => {
            dirtyFieldsRef.current.add("shell");
            setShell(event.target.value);
            void sqliteClient.setSetting(SHELL_KEY, event.target.value).catch(() => undefined);
          }} placeholder="System default" /></label>
          <label>Font size <input type="number" min={9} max={32} value={fontSize} onChange={(event) => {
            const value = Number(event.target.value);
            if (value >= 9 && value <= 32) {
              dirtyFieldsRef.current.add("fontSize");
              setFontSize(value);
              void sqliteClient.setSetting(FONT_SIZE_KEY, value).catch(() => undefined);
            }
          }} /></label>
          <label>Scrollback <input type="number" min={100} max={50000} value={scrollback} onChange={(event) => {
            const value = Number(event.target.value);
            if (value >= 100 && value <= 50000) {
              dirtyFieldsRef.current.add("scrollback");
              setScrollback(value);
              void sqliteClient.setSetting(SCROLLBACK_KEY, value).catch(() => undefined);
            }
          }} /></label>
          <label>Cursor <select value={cursorStyle} onChange={(event) => {
            const value = event.target.value as "block" | "underline" | "bar";
            dirtyFieldsRef.current.add("cursorStyle");
            setCursorStyle(value);
            void sqliteClient.setSetting(CURSOR_STYLE_KEY, value).catch(() => undefined);
          }}><option value="block">Block</option><option value="underline">Underline</option><option value="bar">Bar</option></select></label>
        </div>
      ) : null}
      {active ? (
        <>
          <div className="terminal-meta">{active.shell} • {active.cwd} • {active.status}{active.exitCode != null ? " (" + active.exitCode + ")" : ""}</div>
          <TerminalView terminal={active} fontSize={fontSize} scrollback={scrollback} cursorStyle={cursorStyle} clearSignal={clearSignal} />
        </>
      ) : (
        <div className="terminal-empty">{workspace ? "Select New to open a terminal in this workspace." : "Open a project to use the terminal."}</div>
      )}
      {error ? <div role="alert" className="terminal-error">{error}<button onClick={clearError}>Dismiss</button></div> : null}</>}
    </section>
  );
}
