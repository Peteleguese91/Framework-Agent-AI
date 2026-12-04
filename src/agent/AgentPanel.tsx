import { useEffect, useState } from "react";
import { useModelStore } from "../models/modelStore";
import { useUiStore } from "../ui/state/uiStore";
import { formatSelectionContext } from "../editor/editorStore";
import { useAgentStore } from "./agentStore";
import { ComputerControl } from "../computer/ComputerControl";
import { VoicePanel } from "../voice/VoicePanel";
import { SubagentsPanel } from "../modules/subagents/SubagentsPanel";
import { LaunchButton } from "../ui/components/LaunchButton";
import { MarkdownView } from "./MarkdownView";
import { useEditorStore } from "../editor/editorStore";
import { useWorkspaceStore } from "../project/workspaceStore";
import { workspaceApi } from "../project/workspaceApi";
import { isDesktopRuntime } from "../platform/runtime";

const displayContent = (content: ReturnType<typeof useModelStore.getState>["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content?.filter((part) => part.type === "text").map((part) => part.text).join("\n") ?? "";

function useMentionSuggestions(draft: string) {
  const workspace = useWorkspaceStore((state) => state.workspace);
  const [matches, setMatches] = useState<string[]>([]);
  const mentionMatch = draft.match(/(?:^|\s)@([^\s]*)$/);
  const query = mentionMatch ? mentionMatch[1] : null;

  useEffect(() => {
    if (query === null || !workspace) {
      setMatches([]);
      return;
    }
    const fallbackPool = [
      ...(workspace.projectMap?.entryPoints ?? []),
      ...(workspace.projectMap?.configFiles ?? []),
    ];
    if (!isDesktopRuntime()) {
      const q = query.toLowerCase();
      setMatches(fallbackPool.filter((p) => p.toLowerCase().includes(q)).slice(0, 6));
      return;
    }
    let cancelled = false;
    void workspaceApi
      .search(query || ".")
      .then((results) => {
        if (!cancelled) setMatches((Array.isArray(results) ? results : fallbackPool).slice(0, 6));
      })
      .catch(() => {
        if (!cancelled) setMatches(fallbackPool.slice(0, 6));
      });
    return () => { cancelled = true; };
  }, [query, workspace]);

  return { matches, activeQuery: query };
}

function insertMention(draft: string, path: string): string {
  return draft.replace(/(^|\s)@[^\s]*$/, `$1@${path} `);
}

export function AgentPanel() {
  const agent = useAgentStore();
  const {
    messages, settings, connection, generating, usage, error,
    sessions, sessionId, loadSessions, selectSession, newSession,
    send, cancel, openSettings, clearError,
  } = useModelStore();
  const [draft, setDraft] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const { matches } = useMentionSuggestions(draft);
  const layoutMode = useUiStore((state) => state.layoutMode);
  const toggleLayoutMode = useUiStore((state) => state.toggleLayoutMode);
  const selection = useEditorStore((state) => state.selection);
  const setSelection = useEditorStore((state) => state.setSelection);

  if (agent.mode !== "ASK") return <AgentTaskPanel />;
  const submit = () => {
    const value = draft.trim();
    if (!value) return;
    setDraft("");
    void send(`${value}${formatSelectionContext(selection)}`);
  };

  return (
    <aside className="side-panel agent-panel">
      <div className="panel-heading">
        <span>CHAT</span>
        <div className="chat-header-actions">
          <button type="button" onClick={() => newSession()} title="New chat">+ New</button>
          <button
            type="button"
            onClick={() => {
              if (!historyOpen) void loadSessions();
              setHistoryOpen((v) => !v);
            }}
            title="Session history"
          >
            History
          </button>
          <button
            type="button"
            onClick={toggleLayoutMode}
            aria-label={layoutMode === "chat" ? "Exit fullscreen chat" : "Fullscreen chatbot"}
            title={layoutMode === "chat" ? "Torna a vista IDE (Ctrl+Shift+L)" : "Chatbot Full Screen (Ctrl+Shift+L)"}
          >
            {layoutMode === "chat" ? "⤡" : "⤢"}
          </button>
          <button type="button" onClick={openSettings} title="Model settings">•••</button>
        </div>
      </div>
      {historyOpen ? (
        <div className="session-history" role="region" aria-label="Chat history">
          {sessions.length === 0 ? (
            <small className="muted">No saved sessions yet.</small>
          ) : (
            sessions.map((s) => (
              <button
                key={s.id}
                type="button"
                className={s.id === sessionId ? "active" : undefined}
                onClick={() => {
                  void selectSession(s.id);
                  setHistoryOpen(false);
                }}
              >
                <span>{s.title || "Untitled session"}</span>
                <small>{new Date(s.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</small>
              </button>
            ))
          )}
        </div>
      ) : null}
      <VoicePanel />
      {messages.length === 0 ? (
        <div className="agent-empty">
          <div className="pulse-orb" />
          <h2>{settings.model ? settings.model : "Ready when connected"}</h2>
          <p>This panel is a direct model chat. Use @file to reference project files.</p>
        </div>
      ) : (
        <div className="chat-messages">
          {messages.map((message) => (
            <article key={message.id} className={`chat-message ${message.role}`}>
              <strong>{message.role}</strong>
              <MarkdownView text={displayContent(message.content) || (generating && message.role === "assistant" ? "…" : "")} />
              {message.toolCalls.map((call) => (
                <details key={call.id} className="tool-call">
                  <summary>Tool call: {call.function.name}</summary>
                  <pre>{JSON.stringify(call.function.arguments, null, 2)}</pre>
                  <small>Not executed</small>
                </details>
              ))}
            </article>
          ))}
        </div>
      )}
      {usage ? <div className="token-usage">Input {usage.prompt_tokens} · Output {usage.completion_tokens} · Total {usage.total_tokens}</div> : null}
      {error ? <div className="model-error" role="alert">{error}<button onClick={clearError}>×</button></div> : null}
      <div className="composer-wrap">
        {matches.length > 0 ? (
          <div className="mention-popup" role="listbox" aria-label="File mentions">
            {matches.map((path) => (
              <button key={path} type="button" onClick={() => setDraft((cur) => insertMention(cur, path))}>
                @{path}
              </button>
            ))}
          </div>
        ) : null}
        {selection ? (
          <div className="selection-context-chip" title="Kiri vede il codice evidenziato nell'editor">
            <span>📌 {selection.path.split("/").at(-1)}:{selection.startLine === selection.endLine ? `L${selection.startLine}` : `L${selection.startLine}-${selection.endLine}`}</span>
            <button type="button" onClick={() => setSelection(null)} aria-label="Clear selection context">×</button>
          </div>
        ) : null}
        <div className="composer">
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                submit();
              }
            }}
            disabled={!settings.model || generating}
            placeholder={settings.model ? "Message model… (type @ to attach file)" : "Configure and select a model…"}
            aria-label="Model prompt"
          />
          {generating ? (
            <button onClick={() => void cancel()}>Cancel</button>
          ) : (
            <LaunchButton label="Send" className="gf-launch-compact" onClick={submit} disabled={!draft.trim() || connection === "connecting"} />
          )}
        </div>
      </div>
    </aside>
  );
}

function AgentTaskPanel() {
  const { mode, task, events, approval, error, start, submitUserInput, resolveApproval, pause, resume, stop, clear } = useAgentStore();
  const [goal, setGoal] = useState("");
  const { matches } = useMentionSuggestions(goal);
  const selection = useEditorStore((state) => state.selection);
  const setSelection = useEditorStore((state) => state.setSelection);
  const active = !!task && !["COMPLETED", "FAILED", "CANCELLED"].includes(task.status);
  const submit = () => {
    const value = goal.trim(); if (!value) return; setGoal("");
    const enriched = `${value}${formatSelectionContext(selection)}`;
    if (task?.status === "WAITING_USER") submitUserInput(enriched); else void start(enriched);
  };
  return (
    <aside className="side-panel agent-panel">
      <div className="panel-heading"><span>{mode} ENGINE</span>{task && !active ? <button onClick={clear}>New</button> : null}</div>
      <SubagentsPanel />
      <ComputerControl />
      <VoicePanel />
      {!task ? (
        <div className="agent-empty">
          <div className="pulse-orb" />
          <h2>Controlled autonomous loop</h2>
          <p>Set a goal. Kiri will inspect, act, observe, and verify through the registered tools.</p>
        </div>
      ) : (
        <>
          <section className="agent-task-summary">
            <small>GOAL</small>
            <strong>{task.goal}</strong>
            <span className={`agent-status ${task.status.toLowerCase()}`}>{task.status.replaceAll("_", " ")}</span>
          </section>
          <section className="agent-plan">
            <small>PLAN</small>
            {task.steps.map((step) => (
              <div key={step.id} className={step.status.toLowerCase()}>
                <span>{step.status === "DONE" ? "✓" : step.status === "RUNNING" ? "●" : "○"}</span>
                {step.title}
              </div>
            ))}
          </section>
          <section className="agent-events">
            <small>ACTIONS</small>
            {events.map((event, index) => (
              <div key={`${event.at}-${index}`}>
                <time>{new Date(event.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time>
                <span>{event.summary}</span>
              </div>
            ))}
          </section>
          {task.modifiedFiles.length ? (
            <section className="agent-files">
              <small>FILES CHANGED</small>
              {task.modifiedFiles.map((file) => (
                <button
                  key={file}
                  type="button"
                  className="md-file-chip"
                  onClick={() => void useEditorStore.getState().open(file)}
                  title={`Open ${file}`}
                >
                  {file}
                </button>
              ))}
            </section>
          ) : null}
          {task.finalResult ? (
            <article className="agent-result">
              <MarkdownView text={task.finalResult} />
            </article>
          ) : null}
          <div className="agent-controls">
            {task.status === "PAUSED" ? <button onClick={() => resume()}>Resume</button> : active ? <button onClick={() => pause()}>Pause</button> : null}
            {active ? <button className="danger-button" onClick={() => void stop()}>Stop</button> : null}
          </div>
        </>
      )}
      {approval ? (
        <section className="approval-card" role="alertdialog" aria-label="Agent approval">
          <strong>{approval.risk}: {approval.tool}</strong>
          <p>{approval.reason}</p>
          <pre>{JSON.stringify(approval.arguments, null, 2)}</pre>
          <div>
            <button onClick={() => resolveApproval("REJECT")}>Reject</button>
            <button className="primary-button" onClick={() => resolveApproval("APPROVE_ONCE")}>Approve once</button>
          </div>
        </section>
      ) : null}
      {error ? <div className="model-error">{error}</div> : null}
      <div className="composer-wrap">
        {matches.length > 0 ? (
          <div className="mention-popup" role="listbox" aria-label="File mentions">
            {matches.map((path) => (
              <button key={path} type="button" onClick={() => setGoal((cur) => insertMention(cur, path))}>
                @{path}
              </button>
            ))}
          </div>
        ) : null}
        {selection ? (
          <div className="selection-context-chip" title="Kiri vede il codice evidenziato nell'editor">
            <span>📌 {selection.path.split("/").at(-1)}:{selection.startLine === selection.endLine ? `L${selection.startLine}` : `L${selection.startLine}-${selection.endLine}`}</span>
            <button type="button" onClick={() => setSelection(null)} aria-label="Clear selection context">×</button>
          </div>
        ) : null}
        <div className="composer">
          <textarea
            value={goal}
            onChange={(event) => setGoal(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                submit();
              }
            }}
            disabled={active && task?.status !== "WAITING_USER"}
            placeholder={task?.status === "WAITING_USER" ? "Provide the requested information…" : active ? "Agent is working…" : "Describe a goal… (type @ for files)"}
          />
          <LaunchButton
            label={task?.status === "WAITING_USER" ? "Reply" : "Start"}
            icon={task?.status === "WAITING_USER" ? "reply" : "rocket"}
            onClick={submit}
            disabled={!goal.trim() || (active && task?.status !== "WAITING_USER")}
          />
        </div>
      </div>
    </aside>
  );
}
