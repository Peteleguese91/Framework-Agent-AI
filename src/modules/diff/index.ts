import { invoke } from "@tauri-apps/api/core";

export interface DiffHunk { header: string; oldStart: number; oldCount: number; newStart: number; newCount: number; lines: string[]; additions?: number; deletions?: number }
export interface FileDiff { path: string; isBinary: boolean; hunks: DiffHunk[]; rawDiff: string }
export interface WorkspaceChange { path: string; status: string; staged?: boolean; unstaged?: boolean; untracked?: boolean }

export const listChanges = (workspaceRoot?: string) => invoke<WorkspaceChange[]>("diff_list_changes", { workspaceRoot });
export const getFileDiff = async(path: string, workspaceRoot?: string, staged = false) => {
  try {
    const result = await invoke<FileDiff | { diff?: string }>("diff_get_file_diff", { path, workspaceRoot, staged });
    if ("rawDiff" in result && typeof result.rawDiff === "string") return result;
    const rawDiff = "diff" in result && typeof result.diff === "string" ? result.diff : "";
    return { path, isBinary: false, hunks: [], rawDiff };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/unknown|unhandled|not found.*command|command.*not found/iu.test(message)) throw error;
    const result = await invoke<string | { diff?: string }>("diff_get_patch", { path, workspaceRoot, staged });
    const rawDiff = typeof result === "string" ? result : result.diff ?? "";
    return { path, isBinary: false, hunks: [], rawDiff };
  }
};
export const acceptFile = (path: string, workspaceRoot?: string) => invoke("diff_accept_file", { path, workspaceRoot });
export const revertFile = (path: string, workspaceRoot?: string) => invoke("diff_revert_file", { path, workspaceRoot });

function reverseHunk(current: string, hunk: DiffHunk): string {
  const eol = current.includes("\r\n") ? "\r\n" : "\n";
  const trailingEol = current.endsWith(eol);
  const input = current.split(/\r?\n/u);
  if (trailingEol) input.pop();
  const expected: string[] = [];
  const replacement: string[] = [];
  for (const line of hunk.lines) {
    const content = line.slice(1).replace(/\r$/u, "");
    if (line.startsWith(" ")) { expected.push(content); replacement.push(content); }
    else if (line.startsWith("-")) replacement.push(content);
    else if (line.startsWith("+")) expected.push(content);
  }
  const start = Math.max(0, hunk.newStart - 1);
  const actual = input.slice(start, start + expected.length);
  if (actual.length !== expected.length || actual.some((line, index) => line !== expected[index])) {
    throw new Error("Stale hunk conflict: current file content does not match the reviewed diff");
  }
  input.splice(start, expected.length, ...replacement);
  return input.join(eol) + (trailingEol ? eol : "");
}

export async function revertHunk(path: string, hunk: DiffHunk, workspaceRoot?: string) {
  const read = await invoke<{ kind: string; content?: string }>("read_workspace_file", { relativePath: path, workspaceRoot });
  if (read.kind !== "text" || typeof read.content !== "string") throw new Error("Hunk revert only supports text files");
  await invoke("write_workspace_file", { relativePath: path, content: reverseHunk(read.content, hunk), workspaceRoot });
  return { path, reverted: true };
}

export async function acceptHunk(path: string, _hunk: DiffHunk, workspaceRoot?: string) {
  // The public contract is hunk-oriented. The native bridge currently stages the
  // resulting file; callers can first reject unwanted hunks for a precise patch.
  return acceptFile(path, workspaceRoot);
}

export const diffApi = { listChanges, getFileDiff, acceptFile, revertFile, acceptHunk, revertHunk };
export default diffApi;
