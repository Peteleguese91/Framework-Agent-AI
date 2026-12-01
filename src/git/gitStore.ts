import { create } from "zustand";
import { gitApi } from "./gitApi";
import type { GitChange } from "./types";

interface GitState {
  changes: GitChange[];
  selectedPath: string | null;
  diff: string;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  select: (path: string, staged: boolean) => Promise<void>;
  stage: (path: string) => Promise<void>;
  unstage: (path: string) => Promise<void>;
  reset: () => void;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export const useGitStore = create<GitState>((set) => ({
  changes: [], selectedPath: null, diff: "", loading: false, error: null,
  refresh: async () => {
    set({ loading: true, error: null });
    try { set({ changes: await gitApi.status() }); }
    catch (error) { set({ changes: [], error: message(error) }); }
    finally { set({ loading: false }); }
  },
  select: async (selectedPath, staged) => {
    set({ selectedPath, loading: true, error: null });
    try { set({ diff: await gitApi.diff(selectedPath, staged) }); }
    catch (error) { set({ diff: "", error: message(error) }); }
    finally { set({ loading: false }); }
  },
  stage: async (path) => {
    set({ loading: true, error: null });
    try { set({ changes: await gitApi.stage(path) }); }
    catch (error) { set({ error: message(error) }); }
    finally { set({ loading: false }); }
  },
  unstage: async (path) => {
    set({ loading: true, error: null });
    try { set({ changes: await gitApi.unstage(path) }); }
    catch (error) { set({ error: message(error) }); }
    finally { set({ loading: false }); }
  },
  reset: () => set({ changes: [], selectedPath: null, diff: "", error: null }),
}));
