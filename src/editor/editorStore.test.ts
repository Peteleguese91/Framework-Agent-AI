// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  read: vi.fn(),
  stat: vi.fn(),
  write: vi.fn(),
  search: vi.fn(),
}));
vi.mock("../project/workspaceApi", () => ({ workspaceApi: { ...api } }));
vi.mock("@monaco-editor/react", () => ({
  default: () => createElement("div", { "data-testid": "monaco-editor" }),
  DiffEditor: () => createElement("div", { "data-testid": "monaco-diff" }),
}));

import { useWorkspaceStore } from "../project/workspaceStore";
import { sqliteClient } from "../storage";
import { EditorSurface } from "./EditorSurface";
import { useEditorStore } from "./editorStore";

async function flushAsync() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("editor state", () => {
  afterEach(cleanup);

  beforeEach(async () => {
    vi.clearAllMocks();
    await sqliteClient.setSetting("gravityforge.editor", null);
    await sqliteClient.setSetting("gravityforge.autosave", null);
    api.read.mockResolvedValue({ kind: "text", content: "const a = 1;" });
    api.stat.mockResolvedValue({ size: 12, modifiedAt: 1, readOnly: false });
    api.write.mockResolvedValue({ size: 12, modifiedAt: 2, readOnly: false });
    api.search.mockResolvedValue([]);
    useWorkspaceStore.setState({
      workspace: null,
      recent: [],
      selectedPath: null,
      file: null,
      loading: false,
      error: null,
    });
    useEditorStore.setState({ tabs: [], activePath: null, diffPath: null, error: null });
  });

  it("opens and switches multiple tabs and persists editor session to sqlite", async () => {
    await useEditorStore.getState().open("src/a.ts");
    await useEditorStore.getState().open("src/b.ts");
    expect(useEditorStore.getState().tabs).toHaveLength(2);
    useEditorStore.getState().activate("src/a.ts");
    expect(useEditorStore.getState().activePath).toBe("src/a.ts");
    await flushAsync();

    expect(
      await sqliteClient.getSetting<{ paths: string[]; activePath: string | null }>(
        "gravityforge.editor",
      ),
    ).toEqual({
      paths: ["src/a.ts", "src/b.ts"],
      activePath: "src/a.ts",
    });

    useEditorStore.getState().close("src/a.ts", true);
    await flushAsync();
    expect(
      await sqliteClient.getSetting<{ paths: string[]; activePath: string | null }>(
        "gravityforge.editor",
      ),
    ).toEqual({
      paths: ["src/b.ts"],
      activePath: "src/b.ts",
    });
  });

  it("tracks dirty state and saves", async () => {
    await useEditorStore.getState().open("src/a.ts");
    useEditorStore.getState().change("src/a.ts", "changed");
    expect(useEditorStore.getState().tabs[0]?.dirty).toBe(true);
    await useEditorStore.getState().save();
    expect(api.write).toHaveBeenCalledWith("src/a.ts", "changed");
    expect(useEditorStore.getState().tabs[0]?.dirty).toBe(false);
  });

  it("blocks dirty close and exposes diff state", async () => {
    await useEditorStore.getState().open("src/a.ts");
    useEditorStore.getState().change("src/a.ts", "changed");
    useEditorStore.getState().viewDiff("src/a.ts");
    expect(useEditorStore.getState().diffPath).toBe("src/a.ts");
    expect(useEditorStore.getState().close("src/a.ts")).toBe(false);
    expect(useEditorStore.getState().close("src/a.ts", true)).toBe(true);
  });

  it("hydrates autosave and restores surviving tabs on EditorSurface mount", async () => {
    await sqliteClient.setSetting("gravityforge.autosave", "delay");
    await sqliteClient.setSetting("gravityforge.editor", {
      paths: ["src/missing.ts", "src/kept.ts"],
      activePath: "src/kept.ts",
    });
    api.stat.mockImplementation((path: string) => {
      if (path === "src/missing.ts") return Promise.reject(new Error("missing"));
      return Promise.resolve({ size: 12, modifiedAt: 1, readOnly: false });
    });

    useWorkspaceStore.setState({
      workspace: {
        name: "Demo",
        root: "/workspace",
        projectInfo: {
          name: "Demo",
          projectTypes: [],
          languages: [],
          detectedFrameworks: [],
          hasGit: false,
          mainConfigFiles: [],
        },
        projectMap: {
          mainDirectories: [],
          configFiles: [],
          filesByExtension: {},
          entryPoints: [],
          hasTests: false,
          totalFiles: 0,
          truncated: false,
        },
      },
    });

    render(createElement(EditorSurface));

    await waitFor(() => {
      expect(useEditorStore.getState().tabs.map((tab) => tab.path)).toEqual(["src/kept.ts"]);
      expect(useEditorStore.getState().activePath).toBe("src/kept.ts");
    });

    const select = screen.getByLabelText<HTMLSelectElement>("Autosave");
    await waitFor(() => expect(select.value).toBe("delay"));

    fireEvent.change(select, { target: { value: "off" } });
    await flushAsync();
    expect(await sqliteClient.getSetting("gravityforge.autosave")).toBe("off");
  });
});
