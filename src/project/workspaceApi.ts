import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { FileContent, FileStat, ProjectTreeNode, RecentProject, WorkspaceInfo } from "./types";
import { isDesktopRuntime } from "../platform/runtime";

interface BrowserEntry {
  kind: "file" | "directory";
  name: string;
  relativePath: string;
  handle?: FileSystemHandle;
  file?: File;
  content?: string;
  size: number;
  modifiedAt: number;
}

let browserRootName = "";
let browserEntries = new Map<string, BrowserEntry>();
let browserWorkspace: WorkspaceInfo | null = null;

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", "target", ".next"]);

function isIgnoredName(name: string): boolean {
  return IGNORED_DIRS.has(name);
}

async function scanDirectoryHandle(
  dirHandle: FileSystemDirectoryHandle,
  prefix = "",
  depth = 0,
): Promise<void> {
  if (depth > 4) return;
  const entries = (dirHandle as unknown as {
    values: () => AsyncIterable<FileSystemHandle>;
  }).values();

  for await (const handle of entries) {
    const relativePath = prefix ? `${prefix}/${handle.name}` : handle.name;
    if (handle.kind === "directory") {
      browserEntries.set(relativePath, {
        kind: "directory",
        name: handle.name,
        relativePath,
        handle,
        size: 0,
        modifiedAt: Date.now(),
      });
      if (!isIgnoredName(handle.name)) {
        await scanDirectoryHandle(handle as FileSystemDirectoryHandle, relativePath, depth + 1);
      }
    } else {
      const file = await (handle as FileSystemFileHandle).getFile();
      browserEntries.set(relativePath, {
        kind: "file",
        name: handle.name,
        relativePath,
        handle,
        file,
        size: file.size,
        modifiedAt: file.lastModified,
      });
    }
  }
}

function buildBrowserWorkspaceInfo(name: string): WorkspaceInfo {
  const filesByExtension: Record<string, number> = {};
  const mainDirectories: string[] = [];
  const configFiles: string[] = [];
  const entryPoints: string[] = [];
  let totalFiles = 0;

  for (const entry of browserEntries.values()) {
    if (entry.kind === "directory" && !entry.relativePath.includes("/")) {
      mainDirectories.push(entry.name);
    }
    if (entry.kind === "file") {
      totalFiles += 1;
      const ext = entry.name.includes(".") ? entry.name.split(".").pop() ?? "" : "";
      if (ext) filesByExtension[ext] = (filesByExtension[ext] ?? 0) + 1;
      if (!entry.relativePath.includes("/") && (entry.name.endsWith(".json") || entry.name.endsWith(".toml"))) {
        configFiles.push(entry.relativePath);
      }
      if (entry.name === "index.html" || entry.name === "main.ts" || entry.name === "main.tsx") {
        entryPoints.push(entry.relativePath);
      }
    }
  }

  return {
    name,
    root: name,
    projectInfo: {
      name,
      projectTypes: [],
      languages: Object.keys(filesByExtension).slice(0, 4),
      detectedFrameworks: [],
      hasGit: browserEntries.has(".git"),
      mainConfigFiles: configFiles,
    },
    projectMap: {
      mainDirectories,
      configFiles,
      filesByExtension,
      entryPoints,
      hasTests: false,
      totalFiles,
      truncated: false,
    },
  };
}

function pickViaFileInput(): Promise<WorkspaceInfo | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.setAttribute("webkitdirectory", "");
    input.multiple = true;
    input.style.display = "none";
    document.body.appendChild(input);

    const cleanup = () => {
      input.remove();
    };

    input.addEventListener("change", () => {
      const files = Array.from(input.files ?? []);
      cleanup();
      if (files.length === 0) {
        resolve(null);
        return;
      }
      browserEntries = new Map();
      const firstRel = files[0].webkitRelativePath || files[0].name;
      browserRootName = firstRel.split("/")[0] || "Project";

      for (const file of files) {
        const parts = (file.webkitRelativePath || file.name).split("/");
        const rel = parts.length > 1 ? parts.slice(1).join("/") : file.name;
        if (!rel) continue;

        const segments = rel.split("/");
        for (let i = 1; i < segments.length; i += 1) {
          const dirRel = segments.slice(0, i).join("/");
          if (!browserEntries.has(dirRel)) {
            browserEntries.set(dirRel, {
              kind: "directory",
              name: segments[i - 1],
              relativePath: dirRel,
              size: 0,
              modifiedAt: Date.now(),
            });
          }
        }

        browserEntries.set(rel, {
          kind: "file",
          name: segments[segments.length - 1],
          relativePath: rel,
          file,
          size: file.size,
          modifiedAt: file.lastModified,
        });
      }

      browserWorkspace = buildBrowserWorkspaceInfo(browserRootName);
      resolve(browserWorkspace);
    });

    input.addEventListener("cancel", () => {
      cleanup();
      resolve(null);
    });

    input.click();
  });
}

async function chooseBrowserWorkspace(): Promise<WorkspaceInfo | null> {
  if (typeof window !== "undefined" && "showDirectoryPicker" in window) {
    try {
      const picker = (window as unknown as {
        showDirectoryPicker: (opts?: { mode?: string }) => Promise<FileSystemDirectoryHandle>;
      }).showDirectoryPicker;
      const dirHandle = await picker({ mode: "readwrite" });
      browserRootName = dirHandle.name;
      browserEntries = new Map();
      await scanDirectoryHandle(dirHandle);
      browserWorkspace = buildBrowserWorkspaceInfo(browserRootName);
      return browserWorkspace;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return null;
      }
      throw err;
    }
  }
  return pickViaFileInput();
}

export const workspaceApi = {
  status: (): Promise<[WorkspaceInfo | null, RecentProject[]]> =>
    isDesktopRuntime() ? invoke("workspace_status") : Promise.resolve([browserWorkspace, []]),

  choose: async (): Promise<WorkspaceInfo | null> => {
    if (!isDesktopRuntime()) {
      return chooseBrowserWorkspace();
    }
    const path = await open({ directory: true, multiple: false, title: "Open Project" });
    return typeof path === "string" ? invoke<WorkspaceInfo>("open_workspace", { path }) : null;
  },

  open: (path: string) => invoke<WorkspaceInfo>("open_workspace", { path }),

  refresh: async (): Promise<WorkspaceInfo> => {
    if (!isDesktopRuntime()) {
      if (!browserWorkspace) throw new Error("No workspace open");
      return browserWorkspace;
    }
    return invoke<WorkspaceInfo>("refresh_workspace");
  },

  list: async (relativePath: string): Promise<ProjectTreeNode[]> => {
    if (!isDesktopRuntime()) {
      const prefix = relativePath ? `${relativePath}/` : "";
      const nodes: ProjectTreeNode[] = [];
      for (const entry of browserEntries.values()) {
        if (!entry.relativePath.startsWith(prefix)) continue;
        const rest = entry.relativePath.slice(prefix.length);
        if (!rest || rest.includes("/")) continue;
        nodes.push({
          name: entry.name,
          relativePath: entry.relativePath,
          kind: entry.kind,
          extension: entry.kind === "file" && entry.name.includes(".") ? entry.name.split(".").pop() : undefined,
          size: entry.size,
          modifiedAt: entry.modifiedAt,
          isIgnored: isIgnoredName(entry.name),
          isSymlink: false,
        });
      }
      return nodes.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    }
    return invoke<ProjectTreeNode[]>("list_directory", { relativePath });
  },

  read: async (relativePath: string): Promise<FileContent> => {
    if (!isDesktopRuntime()) {
      const entry = browserEntries.get(relativePath);
      if (!entry || entry.kind !== "file") throw new Error(`File not found: ${relativePath}`);
      if (entry.content !== undefined) return { kind: "text", content: entry.content };
      if (!entry.file) return { kind: "binary" };
      const content = await entry.file.text();
      entry.content = content;
      return { kind: "text", content };
    }
    return invoke<FileContent>("read_workspace_file", { relativePath });
  },

  write: async (relativePath: string, content: string): Promise<FileStat> => {
    if (!isDesktopRuntime()) {
      const entry = browserEntries.get(relativePath);
      if (!entry || entry.kind !== "file") throw new Error(`File not found: ${relativePath}`);
      if (entry.handle && "createWritable" in entry.handle) {
        const writable = await (entry.handle as FileSystemFileHandle).createWritable();
        await writable.write(content);
        await writable.close();
      }
      entry.content = content;
      entry.size = content.length;
      entry.modifiedAt = Date.now();
      return { size: entry.size, modifiedAt: entry.modifiedAt, readOnly: false };
    }
    return invoke<FileStat>("write_workspace_file", { relativePath, content });
  },

  stat: async (relativePath: string): Promise<FileStat> => {
    if (!isDesktopRuntime()) {
      const entry = browserEntries.get(relativePath);
      if (!entry) throw new Error(`File not found: ${relativePath}`);
      return { size: entry.size, modifiedAt: entry.modifiedAt, readOnly: false };
    }
    return invoke<FileStat>("file_stat", { relativePath });
  },

  search: async (query: string): Promise<string[]> => {
    if (!isDesktopRuntime()) {
      const q = query.toLowerCase();
      return Array.from(browserEntries.values())
        .filter((e) => e.kind === "file" && e.relativePath.toLowerCase().includes(q))
        .map((e) => e.relativePath)
        .slice(0, 50);
    }
    return invoke<string[]>("search_workspace_files", { query });
  },

  rename: (relativePath: string, newName: string) =>
    invoke<string>("rename_workspace_path", { relativePath, newName }),

  delete: (relativePath: string) => invoke<void>("delete_workspace_path", { relativePath }),
};
