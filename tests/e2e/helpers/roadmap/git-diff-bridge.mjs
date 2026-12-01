import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";

export function makeWorkspaceInfo(sb, name = "sandbox-repo") {
  return {
    name,
    root: sb.root,
    projectInfo: {
      name,
      projectTypes: ["typescript"],
      languages: ["TypeScript"],
      detectedFrameworks: [],
      packageManager: "npm",
      hasGit: sb.exists(".git"),
      mainConfigFiles: [],
    },
    projectMap: {
      mainDirectories: ["src"],
      configFiles: [],
      filesByExtension: {},
      entryPoints: [],
      hasTests: false,
      totalFiles: 0,
      truncated: false,
    },
  };
}

export function confineSandboxPath(sb, relOrAbs) {
  if (typeof relOrAbs !== "string" || relOrAbs.length === 0) {
    throw new Error("Path must be a non-empty string");
  }
  if (path.isAbsolute(relOrAbs)) {
    const rel = path.relative(sb.root, relOrAbs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Path escapes workspace: ${relOrAbs}`);
    }
    relOrAbs = rel || ".";
  }
  const resolved = sb.resolve(relOrAbs);
  const realRoot = fs.realpathSync(sb.root);
  if (fs.existsSync(resolved)) {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      const targetReal = fs.realpathSync(resolved);
      const relTarget = path.relative(realRoot, targetReal);
      if (relTarget.startsWith("..") || path.isAbsolute(relTarget)) {
        throw new Error(`Symlink escapes workspace: ${relOrAbs}`);
      }
    } else {
      const realTarget = fs.realpathSync(resolved);
      const relTarget = path.relative(realRoot, realTarget);
      if (relTarget.startsWith("..") || path.isAbsolute(relTarget)) {
        throw new Error(`Resolved path escapes workspace: ${relOrAbs}`);
      }
    }
  }
  return {
    abs: resolved,
    rel: path.relative(sb.root, resolved).replaceAll("\\", "/") || ".",
  };
}

function parsePorcelainStatus(stdout) {
  let branch = null;
  let ahead = 0;
  let behind = 0;
  const staged = [];
  const changed = [];
  const untracked = [];
  const conflicted = [];

  for (const line of stdout.split("\n")) {
    if (!line) continue;
    if (line.startsWith("## ")) {
      const header = line.slice(3).trim();
      if (header.startsWith("HEAD (no branch)")) {
        branch = "HEAD (detached)";
      } else {
        const dotIdx = header.indexOf("...");
        branch = (dotIdx === -1 ? header : header.slice(0, dotIdx)).split(" ")[0];
        const mAhead = header.match(/ahead (\d+)/);
        const mBehind = header.match(/behind (\d+)/);
        if (mAhead) ahead = Number(mAhead[1]);
        if (mBehind) behind = Number(mBehind[1]);
      }
      continue;
    }
    const x = line[0];
    const y = line[1];
    const file = line.slice(3).trim();
    if (x === "?" && y === "?") {
      untracked.push(file);
      continue;
    }
    if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) {
      conflicted.push({ path: file, x, y });
    }
    if (x !== " " && x !== "?") {
      staged.push({ path: file, status: x });
    }
    if (y !== " " && y !== "?") {
      changed.push({ path: file, status: y });
    }
  }

  return { branch, ahead, behind, staged, changed, untracked, conflicted };
}

export function parseUnifiedDiff(diffText) {
  const lines = diffText.split("\n");
  const isBinary = lines.some((l) => l.startsWith("Binary files ") || l === "GIT binary patch");
  const hunks = [];
  let current = null;

  for (const line of lines) {
    const hdr = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
    if (hdr) {
      if (current) hunks.push(current);
      current = {
        header: line,
        oldStart: Number(hdr[1]),
        oldCount: hdr[2] !== undefined ? Number(hdr[2]) : 1,
        newStart: Number(hdr[3]),
        newCount: hdr[4] !== undefined ? Number(hdr[4]) : 1,
        lines: [],
        additions: 0,
        deletions: 0,
      };
      continue;
    }
    if (current) {
      if (line.startsWith("+")) current.additions += 1;
      else if (line.startsWith("-")) current.deletions += 1;
      if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ") || line.startsWith("\\")) {
        current.lines.push(line);
      }
    }
  }
  if (current) hunks.push(current);
  return { isBinary, hunks };
}

export async function createGitDiffHandlers(sb, options = {}) {
  const workspaceInfo = options.workspaceInfo ?? makeWorkspaceInfo(sb);
  const snapshots = new Map();

  async function isGitRepo() {
    if (!sb.exists(".git")) return false;
    const res = await sb.git(["rev-parse", "--is-inside-work-tree"], { allowFailure: true });
    return res.code === 0 && res.stdout.trim() === "true";
  }

  async function gitStatus() {
    if (!(await isGitRepo())) {
      return {
        isRepo: false,
        branch: null,
        detached: false,
        ahead: 0,
        behind: 0,
        staged: [],
        changed: [],
        untracked: [],
        conflicted: [],
      };
    }
    const res = await sb.git(["status", "--porcelain=v1", "--untracked-files=all", "-b"]);
    const parsed = parsePorcelainStatus(res.stdout);
    const headRes = await sb.git(["symbolic-ref", "-q", "HEAD"], { allowFailure: true });
    const detached = headRes.code !== 0;
    return {
      isRepo: true,
      detached,
      ...parsed,
    };
  }

  async function listChangedFiles() {
    const st = await gitStatus();
    if (!st.isRepo) return [];
    const seen = new Map();
    for (const item of st.staged) {
      seen.set(item.path, { path: item.path, status: item.status, staged: true });
    }
    for (const item of st.changed) {
      const prev = seen.get(item.path);
      seen.set(item.path, {
        path: item.path,
        status: item.status,
        staged: prev?.staged ?? false,
        unstaged: true,
      });
    }
    for (const file of st.untracked) {
      seen.set(file, { path: file, status: "?", staged: false, untracked: true });
    }
    return [...seen.values()];
  }

  async function getFileDiff(relPath, { staged = false } = {}) {
    const { rel } = confineSandboxPath(sb, relPath);
    const args = staged ? ["diff", "--cached", "--", rel] : ["diff", "--", rel];
    const res = await sb.git(args);
    let diffText = res.stdout;
    if (!diffText && sb.exists(rel)) {
      // Check untracked file
      const untrackedRes = await sb.git(["ls-files", "--others", "--exclude-standard", "--", rel]);
      if (untrackedRes.stdout.trim()) {
        const raw = await fsp.readFile(sb.resolve(rel));
        if (raw.includes(0)) {
          return { path: rel, isBinary: true, hunks: [], rawDiff: `Binary files /dev/null and b/${rel} differ\n` };
        }
        const textLines = raw.toString("utf8").split("\n");
        const body = textLines.map((l) => `+${l}`).join("\n");
        diffText = `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${textLines.length} @@\n${body}\n`;
      }
    }
    const parsed = parseUnifiedDiff(diffText);
    return { path: rel, ...parsed, rawDiff: diffText };
  }

  return {
    workspace_status: async () => [workspaceInfo, []],
    list_directory: async (args = {}) => {
      const { abs, rel } = confineSandboxPath(sb, args.relativePath || ".");
      const entries = await fsp.readdir(abs, { withFileTypes: true });
      return entries
        .filter((e) => e.name !== ".git")
        .map((e) => ({
          name: e.name,
          relativePath: rel === "." ? e.name : `${rel}/${e.name}`,
          kind: e.isDirectory() ? "directory" : "file",
          extension: e.isFile() ? path.extname(e.name).slice(1) : undefined,
          size: 0,
          isIgnored: false,
          isSymlink: e.isSymbolicLink(),
        }));
    },
    read_workspace_file: async (args = {}) => {
      const { abs } = confineSandboxPath(sb, args.relativePath);
      const buf = await fsp.readFile(abs);
      if (buf.includes(0)) return { kind: "binary" };
      return { kind: "text", content: buf.toString("utf8") };
    },
    write_workspace_file: async (args = {}) => {
      const { abs, rel } = confineSandboxPath(sb, args.relativePath);
      if (!snapshots.has(rel) && fs.existsSync(abs)) {
        snapshots.set(rel, await fsp.readFile(abs, "utf8"));
      }
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, args.content ?? "", "utf8");
      const st = await fsp.stat(abs);
      return { size: st.size, modifiedAt: st.mtimeMs, readOnly: false };
    },
    file_stat: async (args = {}) => {
      const { abs } = confineSandboxPath(sb, args.relativePath);
      const st = await fsp.stat(abs);
      return { size: st.size, modifiedAt: st.mtimeMs, readOnly: false };
    },
    search_workspace_files: async (args = {}) => {
      const q = String(args.query ?? "").toLowerCase();
      const files = await sb.listFiles(".");
      return q ? files.filter((f) => f.toLowerCase().includes(q)) : files;
    },

    git_status: async () => gitStatus(),
    git_diff: async (args = {}) => {
      if (!(await isGitRepo())) return { diff: "", files: [] };
      const diffArgs = ["diff"];
      if (args.staged) diffArgs.push("--cached");
      if (args.path) {
        const { rel } = confineSandboxPath(sb, args.path);
        diffArgs.push("--", rel);
      }
      const res = await sb.git(diffArgs);
      return { diff: res.stdout };
    },
    git_stage: async (args = {}) => {
      const paths = Array.isArray(args.paths) ? args.paths : args.path ? [args.path] : [];
      if (paths.length === 0) throw new Error("git_stage requires at least one path");
      const safe = paths.map((p) => confineSandboxPath(sb, p).rel);
      await sb.git(["add", "--", ...safe]);
      return gitStatus();
    },
    git_unstage: async (args = {}) => {
      const paths = Array.isArray(args.paths) ? args.paths : args.path ? [args.path] : [];
      if (paths.length === 0) throw new Error("git_unstage requires at least one path");
      const safe = paths.map((p) => confineSandboxPath(sb, p).rel);
      await sb.git(["reset", "HEAD", "--", ...safe]);
      return gitStatus();
    },
    git_commit: async (args = {}) => {
      const msg = String(args.message ?? "").trim();
      if (!msg) throw new Error("Commit message cannot be empty");
      const st = await gitStatus();
      if (st.staged.length === 0) throw new Error("Nothing staged to commit");
      await sb.git(["commit", "-m", msg]);
      const sha = (await sb.git(["rev-parse", "HEAD"])).stdout.trim();
      return { sha, message: msg };
    },
    git_branches: async () => {
      if (!(await isGitRepo())) return { current: null, branches: [] };
      const res = await sb.git(["branch", "--format=%(HEAD)|%(refname:short)"]);
      const branches = [];
      let current = null;
      for (const line of res.stdout.split("\n")) {
        if (!line.trim()) continue;
        const [head, name] = line.split("|");
        const isCurrent = head.trim() === "*";
        if (isCurrent) current = name;
        branches.push({ name, current: isCurrent });
      }
      return { current, branches };
    },
    git_create_branch: async (args = {}) => {
      const name = String(args.name ?? "");
      if (!name || /\.\.|\s/.test(name)) throw new Error(`Invalid branch name: ${name}`);
      await sb.git(["checkout", "-b", name]);
      return { current: name };
    },
    git_checkout: async (args = {}) => {
      const name = String(args.name ?? "");
      if (!name || /\.\.|\s/.test(name)) throw new Error(`Invalid branch name: ${name}`);
      await sb.git(["checkout", name]);
      return { current: name };
    },
    git_log: async (args = {}) => {
      if (!(await isGitRepo())) return [];
      const limit = Number(args.limit ?? 20);
      const res = await sb.git(["log", `-n${limit}`, "--pretty=format:%H%x1f%s%x1f%an%x1f%at"], {
        allowFailure: true,
      });
      if (res.code !== 0) return [];
      return res.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [sha, message, author, ts] = line.split("\x1f");
          return { sha, message, author, timestamp: Number(ts) };
        });
    },
    git_push: async (args = {}) => {
      const remote = args.remote ?? "origin";
      const pushArgs = ["push"];
      if (args.force) pushArgs.push("--force");
      pushArgs.push(remote);
      if (args.branch) pushArgs.push(args.branch);
      const res = await sb.git(pushArgs);
      return { ok: true, output: res.stdout || res.stderr };
    },
    git_pull: async (args = {}) => {
      const remote = args.remote ?? "origin";
      const pullArgs = ["pull", remote];
      if (args.branch) pullArgs.push(args.branch);
      const res = await sb.git(pullArgs);
      return { ok: true, output: res.stdout || res.stderr };
    },

    diff_list_changes: async () => listChangedFiles(),
    diff_get_file_diff: async (args = {}) => getFileDiff(args.path, { staged: Boolean(args.staged) }),
    diff_accept_file: async (args = {}) => {
      const { rel } = confineSandboxPath(sb, args.path);
      await sb.git(["add", "--", rel]);
      return { path: rel, accepted: true };
    },
    diff_revert_file: async (args = {}) => {
      const { abs, rel } = confineSandboxPath(sb, args.path);
      const tracked = (await sb.git(["ls-files", "--", rel])).stdout.trim();
      if (tracked) {
        await sb.git(["checkout", "HEAD", "--", rel]);
      } else if (fs.existsSync(abs)) {
        await fsp.rm(abs, { force: true });
      }
      return { path: rel, reverted: true };
    },
  };
}

export async function startGitDiffBridge(sb, options = {}) {
  const workspaceInfo = options.workspaceInfo ?? makeWorkspaceInfo(sb);
  const handlers = {
    ...(await createGitDiffHandlers(sb, { workspaceInfo })),
    ...(options.extraHandlers ?? {}),
  };
  const callLog = [];

  const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "content-type");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "POST" && req.url === "/invoke") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid JSON" }));
        return;
      }
      const { cmd, args } = body;
      callLog.push({ cmd, args, timestampMs: Date.now() });
      const handler = handlers[cmd];
      if (typeof handler !== "function") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: `Unknown bridge command: ${cmd}` }));
        return;
      }
      try {
        const result = await handler(args ?? {});
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Not found" }));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}`;

  return {
    url,
    workspaceInfo,
    handlers,
    getCallLog: () => callLog.slice(),
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

export function makeBridgeForwarderFn(cmd) {
  return new Function(
    "args",
    `const base = window.localStorage.getItem("gf.e2e.bridgeUrl");
return fetch(base + "/invoke", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ cmd: ${JSON.stringify(cmd)}, args: args ?? {} })
}).then(async (r) => {
  const payload = await r.json();
  if (!r.ok || !payload.ok) {
    throw new Error(payload.error || ("IPC bridge error for " + ${JSON.stringify(cmd)}));
  }
  return payload.result;
});`
  );
}

export function buildGitDiffTauriCommands(commandNames = null, overrides = {}) {
  const names = commandNames ?? [
    "workspace_status",
    "list_directory",
    "read_workspace_file",
    "write_workspace_file",
    "file_stat",
    "search_workspace_files",
    "git_status",
    "git_diff",
    "git_stage",
    "git_unstage",
    "git_commit",
    "git_branches",
    "git_checkout",
    "git_create_branch",
    "git_log",
    "git_push",
    "git_pull",
    "diff_list_changes",
    "diff_get_file_diff",
    "diff_accept_file",
    "diff_revert_file",
  ];
  const cmds = {};
  for (const name of names) {
    cmds[name] = makeBridgeForwarderFn(name);
  }
  return { ...cmds, ...overrides };
}
