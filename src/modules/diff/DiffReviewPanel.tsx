import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useWorkspaceStore } from "../../project/workspaceStore";
import { acceptFile, getFileDiff, listChanges, revertFile, type FileDiff, type WorkspaceChange } from ".";

export function DiffReviewPanel() {
  const workspace = useWorkspaceStore((state) => state.workspace);
  const [changes, setChanges] = useState<WorkspaceChange[]>([]);
  const [selected, setSelected] = useState<FileDiff | null>(null);
  const [error, setError] = useState("");
  const [pushing, setPushing] = useState(false);
  const [pushMsg, setPushMsg] = useState("");
  const push = async () => {
    if (!workspace) { setError("Apri prima un progetto per fare push."); return; }
    setError(""); setPushMsg(""); setPushing(true);
    try {
      await invoke("terminal_exec", { command: "git push", cwd: workspace.root });
      setPushMsg("Push completato!");
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPushing(false);
    }
  };
  const refresh = async () => { if (!workspace) return; setChanges(await listChanges(workspace.root)); };
  // refresh is intentionally rebound to the active workspace root.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void refresh().catch((reason: unknown) => setError(String(reason))); }, [workspace?.root]);
  const choose = async (path: string) => { if (workspace) setSelected(await getFileDiff(path, workspace.root)); };
  useEffect(() => {
    if (changes.length === 1 && selected?.path !== changes[0].path) {
      void choose(changes[0].path).catch((reason: unknown) => setError(String(reason)));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changes, selected?.path, workspace?.root]);
  const action = async (kind: "accept"|"revert") => {
    const path = selected?.path ?? changes[0]?.path;
    if (!workspace || !path) return;
    if (kind === "accept") await acceptFile(path, workspace.root); else await revertFile(path, workspace.root);
    setSelected(null); await refresh();
  };
  return <div className="changes-panel" aria-label="Diff review">
    <aside className="changes-list"><header><strong>DIFF REVIEW</strong><div style={{ display: "flex", gap: 6 }}><button onClick={() => void refresh()}>Refresh</button><button onClick={() => void push()} disabled={pushing}>{pushing ? "Pushing…" : "Push"}</button></div></header>
      {pushMsg ? <p style={{ color: "#4ade80", fontSize: 12, padding: "4px 8px" }}>{pushMsg}</p> : null}
      {changes.map((change) => <button className="change-file" key={change.path} onClick={() => void choose(change.path)}>{change.status} {change.path}</button>)}
      {error ? <p role="alert">{error}</p> : null}
    </aside>
    <section className="git-diff">{changes.length > 0 ? <><div className="browser-actions"><button onClick={() => void action("accept")}>Accept / Stage</button><button onClick={() => void action("revert")}>Revert file</button></div>{selected ? <pre>{selected.rawDiff}</pre> : "Select a changed file to review its unified diff."}</> : "No changes to review."}</section>
  </div>;
}
