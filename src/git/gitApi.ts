import { invoke } from "@tauri-apps/api/core";
import type { GitChange } from "./types";

type GitStatusResult = GitChange[] | { isRepo?: boolean; staged?: Array<{ path: string; status: string }>; changed?: Array<{ path: string; status: string }|string>; untracked?: string[]; conflicted?: string[] };
const normalizeStatus = (value: GitStatusResult): GitChange[] => {
  if (Array.isArray(value)) return value;
  if (value.isRepo === false) throw new Error("Not a Git repository. Initialize Git to track changes.");
  const changes = new Map<string, GitChange>();
  const ensure = (path: string) => changes.get(path) ?? { path, originalPath: null, indexStatus: " ", worktreeStatus: " " };
  for (const item of value.staged ?? []) { const change = ensure(item.path); change.indexStatus = item.status; changes.set(item.path, change); }
  for (const item of value.changed ?? []) { const path=typeof item==="string"?item:item.path;const status=typeof item==="string"?"M":item.status; const change = ensure(path); change.worktreeStatus = status; changes.set(path, change); }
  for (const path of value.untracked ?? []) changes.set(path, { path, originalPath: null, indexStatus: "?", worktreeStatus: "?" });
  for (const path of value.conflicted ?? []) changes.set(path, { path, originalPath: null, indexStatus: "U", worktreeStatus: "U" });
  return [...changes.values()];
};

export const gitApi = {
  status: () => invoke<GitStatusResult>("git_status").then(normalizeStatus),
  diff: (path: string, staged: boolean) => invoke<string | { diff?: string }>("git_diff", { path, staged })
    .then((value) => typeof value === "string" ? value : value.diff ?? ""),
  stage: (path: string) => invoke<GitStatusResult>("git_stage", { path }).then(normalizeStatus),
  unstage: (path: string) => invoke<GitStatusResult>("git_unstage", { path }).then(normalizeStatus),
  commit: (message: string) => invoke<{ sha: string; message: string }>("git_commit", { message }),
};
