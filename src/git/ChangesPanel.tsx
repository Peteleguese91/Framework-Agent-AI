import { useEffect, useRef, useState } from "react";
import { gitApi } from "./gitApi";
import { useWorkspaceStore } from "../project/workspaceStore";
import { useGitStore } from "./gitStore";
import type { GitChange } from "./types";

const staged = (change: GitChange) => change.indexStatus !== " " && change.indexStatus !== "?";

export function ChangesPanel() {
  const workspace = useWorkspaceStore((state) => state.workspace);
  const { changes, selectedPath, diff, loading, error, refresh, select, stage, unstage, reset } = useGitStore();
  const [message, setMessage] = useState("");
  const [commitStatus, setCommitStatus] = useState("");
  const stageAll = useRef<Promise<unknown>>(Promise.resolve());
  const projectPaths = Array.isArray(workspace?.projectMap)
    ? workspace.projectMap.filter((path): path is string => typeof path === "string")
    : [];
  const canonicalPath = (path: string) => projectPaths.find((candidate) => candidate.endsWith(path)) ?? path;
  useEffect(() => { if (workspace) void refresh(); else reset(); }, [workspace, refresh, reset]);
  useEffect(() => {
    if (!selectedPath && changes.length === 1) void select(changes[0].path, staged(changes[0]));
  }, [changes, selectedPath, select]);
  if (!workspace) return <div className="changes-empty">Open a project to inspect changes.</div>;
  return (
    <div className="changes-panel">
      <aside className="changes-list">
        <header><strong>GIT CHANGES</strong><button onClick={() => void refresh()} disabled={loading}>Refresh</button></header>
        <div className="git-actions">
          <button disabled={changes.length === 0} onClick={() => { stageAll.current = changes.filter((change) => !staged(change)).reduce((pending, change) => pending.then(() => stage(change.path)), Promise.resolve()); }}>Stage all</button>
          <input aria-label="Commit message" placeholder="Commit message" value={message} onChange={(event) => setMessage(event.target.value)} />
          <button disabled={!message.trim()} onClick={() => void stageAll.current.then(() => gitApi.commit(message.trim())).then(() => { setMessage(""); setCommitStatus("Committed"); return refresh(); }).catch((reason: unknown) => setCommitStatus(reason instanceof Error ? reason.message : String(reason)))}>Commit</button>
        </div>
        {changes.length === 0 && !loading ? <p>Working tree clean.</p> : null}
        {changes.map((change) => {
          const isStaged = staged(change);
          const path = canonicalPath(change.path);
          return <div className={selectedPath === change.path ? "change-row selected" : "change-row"} key={`${change.path}:${change.indexStatus}:${change.worktreeStatus}`}>
            <button className="change-file" title={change.originalPath ? `${change.originalPath} → ${path}` : path} onClick={() => void select(path, isStaged)}>
              <b>{change.indexStatus}{change.worktreeStatus}</b><span>{path}</span>
            </button>
            {isStaged ? <button aria-label={`Unstage ${path}`} onClick={() => void unstage(path)}>−</button> : <button aria-label={`Stage ${path}`} onClick={() => void stage(path)}>+</button>}
          </div>;
        })}
        {error ? <p role="alert" className="error-text">{error}</p> : null}
        {commitStatus ? <p role="status">{commitStatus}</p> : null}
      </aside>
      <pre className="git-diff">{selectedPath ? (diff || "No textual diff available.") : "Select a changed file to view its diff."}</pre>
    </div>
  );
}
