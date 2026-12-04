import Editor, { DiffEditor, type OnMount } from "@monaco-editor/react";
import { useEffect, useRef, useState } from "react";
import { useWorkspaceStore } from "../project/workspaceStore";
import { workspaceApi } from "../project/workspaceApi";
import { sqliteClient } from "../storage";
import { useUiStore } from "../ui/state/uiStore";
import { ThemeSwitch } from "../ui/components/ThemeSwitch";
import { useEditorStore } from "./editorStore";
import { useMiniKiriStore } from "../ui/state/miniKiriStore";
import { JarvisCore } from "../ui/components/JarvisCore";

type PromptMode = "commands" | "files" | null;
const EDITOR_STATE_KEY = "kiri.editor";
const AUTOSAVE_KEY = "kiri.autosave";
let mountedEditor: Parameters<OnMount>[0] | null = null;

export function EditorSurface() {
  const [codeTheme, setCodeTheme] = useState<"vs-dark" | "vs-light">(() => {
    try {
      return localStorage.getItem("kiri-editor-theme") === "vs-light" ? "vs-light" : "vs-dark";
    } catch {
      return "vs-dark";
    }
  });
  const toggleCodeTheme = () => {
    setCodeTheme((prev) => {
      const next = prev === "vs-dark" ? "vs-light" : "vs-dark";
      try { localStorage.setItem("kiri-editor-theme", next); } catch { /* ignore */ }
      return next;
    });
  };
  const workspace = useWorkspaceStore((s) => s.workspace);
  const choose = useWorkspaceStore((s) => s.choose);
  const toggleBottom = useUiStore((s) => s.toggleBottomPanel);
  const {
    tabs,
    activePath,
    diffPath,
    activate,
    change,
    save,
    saveAll,
    close,
    closeAll,
    viewDiff,
    open,
    checkExternal,
  } = useEditorStore();
  const [closePath, setClosePath] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<PromptMode>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<string[]>([]);
  const [autosave, setAutosave] = useState(false);
  const restoredRef = useRef(false);
  const autosaveDirtyRef = useRef(false);
    const active = tabs.find((t) => t.path === activePath) ?? null;
  useEffect(() => {
    useMiniKiriStore.getState().setActive(Boolean(active));
  }, [active]);

  useEffect(() => {
    let cancelled = false;
    void sqliteClient
      .getSetting<string>(AUTOSAVE_KEY)
      .then((value) => {
        if (!cancelled && !autosaveDirtyRef.current && value !== null) {
          setAutosave(value === "delay");
        }
      })
      .catch(() => {
        /* Keep default autosave state when storage read fails. */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => void checkExternal(), 2500);
    return () => clearInterval(timer);
  }, [checkExternal]);

  useEffect(() => {
    if (!workspace || restoredRef.current) return;
    let cancelled = false;
    void (async () => {
      try {
        const saved = await sqliteClient.getSetting<{
          paths?: unknown;
          activePath?: unknown;
        }>(EDITOR_STATE_KEY);
        if (cancelled) return;
        restoredRef.current = true;
        if (!saved || typeof saved !== "object") return;
        const paths = Array.isArray(saved.paths)
          ? saved.paths.filter((item): item is string => typeof item === "string")
          : [];
        for (const path of paths) {
          if (cancelled) return;
          try {
            await open(path);
          } catch {
            /* Ignore missing or unreadable files during session restore. */
          }
        }
        if (
          !cancelled &&
          typeof saved.activePath === "string" &&
          useEditorStore.getState().tabs.some((tab) => tab.path === saved.activePath)
        ) {
          activate(saved.activePath);
        }
      } catch {
        /* Ignore invalid or unreadable session data. */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspace, open, activate]);

  useEffect(() => {
    if (!autosave || !active?.dirty) return;
    const timer = window.setTimeout(() => void save(active.path), 1000);
    return () => window.clearTimeout(timer);
  }, [autosave, active?.content, active?.dirty, active?.path, save]);

  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => {
      if (tabs.some((t) => t.dirty)) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [tabs]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      if (event.key.toLowerCase() === "s") {
        event.preventDefault();
        void (event.shiftKey ? saveAll() : save());
      } else if (event.key.toLowerCase() === "w") {
        event.preventDefault();
        if (active && !close(active.path)) setClosePath(active.path);
      } else if (event.key.toLowerCase() === "p") {
        event.preventDefault();
        setPrompt(event.shiftKey ? "commands" : "files");
        setQuery("");
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [active, close, save, saveAll]);

  useEffect(() => {
    if (prompt === "files") void workspaceApi.search(query).then(setResults);
    else setResults([]);
  }, [prompt, query]);

  const mount: OnMount = (editor, monaco) => {
    mountedEditor = editor;
    editor.addAction({
      id: "kiri.format",
      label: "Format Document",
      keybindings: [monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF],
      run: () => editor.getAction("editor.action.formatDocument")?.run(),
    });
    let debounceTimer: number | undefined;

    const syncMiniKiriSelection = () => {
      const sel = editor.getSelection();
      const model = editor.getModel();
      const domRect = editor.getDomNode()?.getBoundingClientRect();
      if (!sel || !model || !domRect || sel.isEmpty()) {
        useMiniKiriStore.getState().setIdle();
        return;
      }
      const selectedCode = model.getValueInRange(sel);
      if (!selectedCode.trim()) {
        useMiniKiriStore.getState().setIdle();
        return;
      }
      const startCoords = editor.getScrolledVisiblePosition(sel.getStartPosition());
      const endCoords = editor.getScrolledVisiblePosition(sel.getEndPosition());
      if (!startCoords || !endCoords) {
        useMiniKiriStore.getState().setIdle();
        return;
      }
      const top = domRect.top + Math.min(startCoords.top, endCoords.top);
      const bottom = domRect.top + Math.max(startCoords.top + startCoords.height, endCoords.top + endCoords.height);
      const left = domRect.left + Math.min(startCoords.left, endCoords.left);
      const right = domRect.left + Math.max(startCoords.left, endCoords.left);

      if (bottom < domRect.top || top > domRect.bottom) {
        useMiniKiriStore.getState().setIdle();
        return;
      }

      const clampedTop = Math.max(domRect.top, top);
      const clampedBottom = Math.min(domRect.bottom, bottom);
      const height = Math.max(18, clampedBottom - clampedTop);
      const width = Math.max(24, Math.abs(right - left));

      useMiniKiriStore.getState().setScanning(
        { top: clampedTop, left, width, height },
        selectedCode,
      );
    };

    const selDisposable = editor.onDidChangeCursorSelection(() => {
      const sel = editor.getSelection();
      const model = editor.getModel();
      if (!sel || !model || sel.isEmpty()) {
        if (useEditorStore.getState().selection !== null) {
          useEditorStore.getState().setSelection(null);
        }
        window.clearTimeout(debounceTimer);
        useMiniKiriStore.getState().setIdle();
        return;
      }
      const text = model.getValueInRange(sel).trim();
      if (!text) {
        if (useEditorStore.getState().selection !== null) {
          useEditorStore.getState().setSelection(null);
        }
        window.clearTimeout(debounceTimer);
        useMiniKiriStore.getState().setIdle();
        return;
      }
      const endPos = sel.getEndPosition();
      const coords = editor.getScrolledVisiblePosition(endPos);
      const domRect = editor.getDomNode()?.getBoundingClientRect();
      if (coords && domRect) {
        const activeFile = useEditorStore.getState().activePath ?? "";
        useEditorStore.getState().setSelection({
          path: activeFile,
          startLine: sel.startLineNumber,
          endLine: sel.endLineNumber,
          text,
          top: domRect.top + coords.top,
          left: domRect.left + coords.left,
          lines: sel.endLineNumber - sel.startLineNumber + 1,
        });
      }
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(syncMiniKiriSelection, 100);
    });

    const scrollDisposable = editor.onDidScrollChange(() => {
      if (useMiniKiriStore.getState().mode === "scanning") {
        syncMiniKiriSelection();
      }
    });

    const disposeListener = editor.onDidDispose(() => {
      window.clearTimeout(debounceTimer);
      selDisposable.dispose();
      scrollDisposable.dispose();
      disposeListener.dispose();
    });
  };
  const requestClose = (path: string) => {
    if (!close(path)) setClosePath(path);
  };
  const commands = [
    { name: "Open Project", run: () => void choose() },
    { name: "Save", run: () => void save() },
    { name: "Save All", run: () => void saveAll() },
    { name: "Close File", run: () => active && requestClose(active.path) },
    { name: "Close All", run: () => { if (!closeAll()) setClosePath("*"); } },
    { name: "Go to Line", run: () => void mountedEditor?.getAction("editor.action.gotoLine")?.run() },
    { name: "Toggle Bottom Panel", run: toggleBottom },
    { name: "View Changes", run: () => active && viewDiff(active.path) },
  ];
  return (
    <section className="editor-surface">
      <div className="editor-tabs">
        {tabs.length ? (
          tabs.map((tab) => (
            <div
              className={`editor-tab ${tab.path === activePath ? "active" : ""}`}
              key={tab.path}
              onClick={() => activate(tab.path)}
            >
              <span>{tab.filename}{tab.dirty ? " ●" : ""}</span>
              <button onClick={(e) => { e.stopPropagation(); requestClose(tab.path); }}>×</button>
            </div>
          ))
        ) : (
          <div className="editor-tab active">{workspace ? "Project Map" : "Welcome"}</div>
        )}
        <div className="editor-actions">
          <ThemeSwitch
            isDark={codeTheme === "vs-dark"}
            onToggle={toggleCodeTheme}
            size={9}
            ariaLabel={codeTheme === "vs-dark" ? "Tema editor chiaro" : "Tema editor scuro"}
            title={codeTheme === "vs-dark" ? "Passa editor codice a tema chiaro" : "Passa editor codice a tema scuro"}
          />
          <select
            aria-label="Autosave"
            value={autosave ? "delay" : "off"}
            onChange={(e) => {
              const enabled = e.target.value === "delay";
              autosaveDirtyRef.current = true;
              setAutosave(enabled);
              void sqliteClient
                .setSetting(AUTOSAVE_KEY, enabled ? "delay" : "off")
                .catch(() => undefined);
            }}
          >
            <option value="off">Autosave: Off</option>
            <option value="delay">Autosave: After Delay</option>
          </select>
          <button onClick={() => void save()} disabled={!active?.dirty}>Save</button>
          <button onClick={() => void saveAll()} disabled={!tabs.some((t) => t.dirty)}>Save All</button>
          {active ? <button onClick={() => viewDiff(active.path)}>View Changes</button> : null}
        </div>
      </div>
      {active ? (
        <>
          <div className="breadcrumb">
            {active.path.split("/").join("  ›  ")}
            {active.large ? "  ·  Large file (read-only)" : ""}
            {active.conflict ? "  ·  External change conflict" : ""}
          </div>
          <div className="monaco-host">
            {diffPath === active.path ? (
              <DiffEditor
                original={active.originalContent}
                modified={active.content}
                language={active.language}
                theme={codeTheme}
                options={{
                  readOnly: true,
                  renderSideBySide: true,
                  minimap: { enabled: false },
                  overviewRulerLanes: 0,
                  scrollbar: { vertical: "hidden", verticalScrollbarSize: 0 },
                }}
              />
            ) : (
              <Editor
                path={`file:///${active.path}`}
                value={active.content}
                language={active.language}
                theme={codeTheme}
                onChange={(value) => change(active.path, value ?? "")}
                onMount={mount}
                options={{
                  readOnly: active.readOnly,
                  minimap: { enabled: false },
                  overviewRulerLanes: 0,
                  scrollbar: { vertical: "hidden", verticalScrollbarSize: 0 },
                  automaticLayout: true,
                  wordWrap: "off",
                  formatOnPaste: false,
                }}
              />
            )}
          </div>
        </>
      ) : <JarvisCore />}
      {prompt ? (
        <div className="palette-backdrop" onClick={() => setPrompt(null)}>
          <div className="palette" onClick={(e) => e.stopPropagation()}>
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={prompt === "files" ? "Quick Open…" : "Command Palette…"}
            />
            <div>
              {prompt === "files"
                ? results.map((path) => (
                    <button key={path} onClick={() => { void open(path); setPrompt(null); }}>
                      {path}
                    </button>
                  ))
                : commands
                    .filter((c) => c.name.toLowerCase().includes(query.toLowerCase()))
                    .map((c) => (
                      <button key={c.name} onClick={() => { c.run(); setPrompt(null); }}>
                        {c.name}
                      </button>
                    ))}
            </div>
          </div>
        </div>
      ) : null}
      {closePath ? (
        <div className="palette-backdrop">
          <div className="unsaved-dialog">
            <h3>Unsaved changes</h3>
            <p>Save changes before closing?</p>
            <button
              onClick={() => {
                const targets =
                  closePath === "*"
                    ? tabs.filter((t) => t.dirty).map((t) => t.path)
                    : [closePath];
                void (async () => {
                  for (const path of targets) await save(path);
                  if (closePath === "*") closeAll(true);
                  else close(closePath, true);
                  setClosePath(null);
                })();
              }}
            >
              Save
            </button>
            <button
              onClick={() => {
                if (closePath === "*") closeAll(true);
                else close(closePath, true);
                setClosePath(null);
              }}
            >
              Don&apos;t Save
            </button>
            <button onClick={() => setClosePath(null)}>Cancel</button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
