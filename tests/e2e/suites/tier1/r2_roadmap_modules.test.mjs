import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import {
  defineSuite,
  assert,
  assertEqual,
  assertIncludes,
  assertMatches,
} from "../../fixtures/test-contracts.mjs";
import { startMockLlmServer } from "../../fixtures/mock-llm-server.mjs";
import { startMockMcpServer } from "../../fixtures/mock-mcp-server.mjs";
import { runProcess } from "../../fixtures/workspace-sandbox.mjs";
import {
  importTs,
  resolveRoadmapModule,
  resolveCapabilityFn,
  requireFilesExist,
  withNodeTauriGlobals,
} from "../../helpers/roadmap/ts-loader.mjs";
import {
  assertCargoCheckPasses,
  assertCargoTestsPass,
  resolveSidecarEntrypoint,
  createJsonRpcStdioClient,
  assertNoOrphanProcesses,
} from "../../helpers/roadmap/process-probes.mjs";
import {
  createFormatSampleImages,
  createOcrTextPng,
  createMultiRegionOcrPng,
  parseImageDataUrl,
  inspectImageHeader,
} from "../../helpers/roadmap/image-fixtures.mjs";
import {
  startGitDiffBridge,
  buildGitDiffTauriCommands,
  makeWorkspaceInfo,
} from "../../helpers/roadmap/git-diff-bridge.mjs";
import {
  initGravityForgeSchema,
  createSqliteIpcHandlers,
  startTauriBridgeServer,
} from "../../helpers/roadmap/sqlite-bridge.mjs";
import {
  createSandboxWorkspaceInfo,
  createMockLlmTurnRunner,
  createEventRecorder,
} from "../../helpers/roadmap/agent-harness.mjs";
import { openRoadmapUiSession } from "../../helpers/roadmap/ui-harness.mjs";
import {
  assertRustModuleWired,
  loadRegistryWithRoadmapModules,
  getToolsByPrefix,
  invokeRegistryTool,
  loadAgentCoreModules,
  loadSubagentModuleOrFail,
  installTauriBridgeForTest,
} from "../../helpers/roadmap/roadmap-contracts.mjs";

function firstPresent(obj, keys) {
  for (const k of keys) {
    if (obj && obj[k] !== undefined) return obj[k];
  }
  return undefined;
}

async function startLocalTestHttpServer(ctx, handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      srv.removeListener("error", reject);
      resolve();
    });
  });
  ctx.registerCleanup(
    () =>
      new Promise((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections?.();
      })
  );
  const addr = srv.address();
  return { url: `http://127.0.0.1:${addr.port}`, port: addr.port, server: srv };
}

export const tests = defineSuite([
  // ==========================================================================
  // F14 — Roadmap 1: Git UI & Tools (6 Tier 1 tests)
  // ==========================================================================
  {
    id: "F14-T1-01",
    tier: 1,
    feature: "F14",
    title: "Rust Git backend module exists, wires git_* commands in lib.rs, compiles & passes cargo test",
    tags: ["roadmap", "git", "rust"],
    timeoutMs: 180_000,
    async fn(ctx) {
      assertRustModuleWired(ctx.repoRoot, { modName: "git", commandPrefix: "git" });
      await assertCargoCheckPasses({ repoRoot: ctx.repoRoot, timeoutMs: 150_000 });
      const res = await assertCargoTestsPass({
        repoRoot: ctx.repoRoot,
        filter: "git",
        minPassed: 1,
        timeoutMs: 150_000,
      });
      assert(res.totalPassed >= 1, `Expected >= 1 passing git Rust test, got ${res.totalPassed}`);
    },
  },
  {
    id: "F14-T1-02",
    tier: 1,
    feature: "F14",
    title: "ToolRegistry registers git.* tools with schemas and expected risk tiers",
    tags: ["roadmap", "git", "tools"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["git"]);
      const gitTools = getToolsByPrefix(registry, "git.");
      assert(gitTools.length >= 6, `Expected >= 6 git.* tools, got ${gitTools.length}`);

      const requiredNames = ["git.status", "git.diff", "git.stage", "git.unstage", "git.commit", "git.branches", "git.log"];
      for (const name of requiredNames) {
        const tool = registry.get(name);
        assert(tool, `Expected ToolRegistry to register '${name}'`);
      }

      const statusCheck = registry.validate("git.status", {});
      assertEqual(statusCheck.risk, "SAFE", "git.status must be SAFE");
      const diffCheck = registry.validate("git.diff", {});
      assertEqual(diffCheck.risk, "SAFE", "git.diff must be SAFE");
      const logCheck = registry.validate("git.log", {});
      assertEqual(logCheck.risk, "SAFE", "git.log must be SAFE");
      const branchCheck = registry.validate("git.branches", {});
      assertEqual(branchCheck.risk, "SAFE", "git.branches must be SAFE");

      const stageCheck = registry.validate("git.stage", { paths: ["README.md"] });
      assertEqual(stageCheck.risk, "MODERATE", "git.stage must be MODERATE");
      const commitCheck = registry.validate("git.commit", { message: "feat: add test" });
      assertEqual(commitCheck.risk, "MODERATE", "git.commit must be MODERATE");

      if (registry.get("git.push")) {
        const pushForceCheck = registry.validate("git.push", { force: true });
        assertEqual(pushForceCheck.risk, "DANGEROUS", "git.push with force=true must be DANGEROUS");
      }
    },
  },
  {
    id: "F14-T1-03",
    tier: 1,
    feature: "F14",
    title: "Git status, stage, unstage & commit lifecycle against real sandboxed repository",
    tags: ["roadmap", "git"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({
        initGit: true,
        files: { "README.md": "# Sandbox\n" },
      });
      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);

      const { registry, loadedModules } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["git"]);
      assert(loadedModules.git, "src/modules/git/ must load");

      await sb.writeFile("README.md", "# Sandbox Updated\n");
      await sb.writeFile("src/app.ts", "export const ready = true;\n");

      const status1 = await invokeRegistryTool(registry, "git.status", { workspaceRoot: sb.root });
      const statusText1 = JSON.stringify(status1);
      assertIncludes(statusText1, "README.md");
      assertIncludes(statusText1, "src/app.ts");

      await invokeRegistryTool(registry, "git.stage", { paths: ["src/app.ts"], workspaceRoot: sb.root });
      const cached1 = (await sb.git(["diff", "--cached", "--name-only"])).stdout;
      assertIncludes(cached1, "src/app.ts");

      await invokeRegistryTool(registry, "git.unstage", { paths: ["src/app.ts"], workspaceRoot: sb.root });
      const cached2 = (await sb.git(["diff", "--cached", "--name-only"])).stdout.trim();
      assertEqual(cached2, "", "src/app.ts should be unstaged");

      await invokeRegistryTool(registry, "git.stage", { paths: ["README.md", "src/app.ts"], workspaceRoot: sb.root });
      await invokeRegistryTool(registry, "git.commit", { message: "feat: initial app", workspaceRoot: sb.root });

      const lastMsg = (await sb.git(["log", "-1", "--pretty=%s"])).stdout.trim();
      assertEqual(lastMsg, "feat: initial app");
      const cleanStatus = (await sb.git(["status", "--porcelain"])).stdout.trim();
      assertEqual(cleanStatus, "", "Working tree should be clean after commit");
    },
  },
  {
    id: "F14-T1-04",
    tier: 1,
    feature: "F14",
    title: "Git branches list, create/switch & commit log history",
    tags: ["roadmap", "git"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({
        initGit: true,
        files: { "index.ts": "export const v = 1;\n" },
      });
      await sb.writeFile("index.ts", "export const v = 2;\n");
      await sb.git(["add", "index.ts"]);
      await sb.git(["commit", "-m", "chore: bump v2"]);
      await sb.git(["branch", "feature/alpha"]);

      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);

      const { registry, loadedModules } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["git"]);
      const gitExports = loadedModules.git.exports;

      const branchList = await invokeRegistryTool(registry, "git.branches", { workspaceRoot: sb.root });
      assertIncludes(JSON.stringify(branchList), "feature/alpha");

      const createOrSwitch =
        resolveCapabilityFn(gitExports, ["createBranch", "checkoutBranch", "checkout", "switchBranch"], ["gitApi", "api", "default"]);
      assert(
        registry.get("git.checkout") || registry.get("git.create_branch") || createOrSwitch,
        "Expected branch creation/checkout capability in git module or ToolRegistry"
      );

      if (registry.get("git.create_branch")) {
        await invokeRegistryTool(registry, "git.create_branch", { name: "feature/beta", workspaceRoot: sb.root });
      } else if (registry.get("git.checkout")) {
        await invokeRegistryTool(registry, "git.checkout", { name: "feature/beta", create: true, workspaceRoot: sb.root });
      } else {
        await createOrSwitch("feature/beta", true);
      }

      const activeBranch = (await sb.git(["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
      assertEqual(activeBranch, "feature/beta");

      const logRes = await invokeRegistryTool(registry, "git.log", { limit: 10, workspaceRoot: sb.root });
      const logStr = JSON.stringify(logRes);
      assertIncludes(logStr, "chore: bump v2");
      assertIncludes(logStr, "Initial sandbox commit");
    },
  },
  {
    id: "F14-T1-05",
    tier: 1,
    feature: "F14",
    title: "Git push & pull against local bare remote repository",
    tags: ["roadmap", "git"],
    timeoutMs: 35_000,
    async fn(ctx) {
      const remoteSb = await ctx.createSandbox({ initGit: false });
      await remoteSb.git(["init", "--bare", "-b", "main"], { allowFailure: true });
      if (!fs.existsSync(path.join(remoteSb.root, "HEAD"))) {
        await remoteSb.git(["init", "--bare"]);
      }

      const sb = await ctx.createSandbox({ initGit: true, files: { "README.md": "hello\n" } });
      const branch = (await sb.git(["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
      await sb.git(["remote", "add", "origin", remoteSb.root]);
      await sb.git(["push", "-u", "origin", branch]);

      const peerSb = await ctx.createSandbox({ initGit: false });
      await runProcess("git", ["clone", remoteSb.root, peerSb.root], {
        env: { LC_ALL: "C", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      });
      await peerSb.git(["config", "user.name", "Peer"]);
      await peerSb.git(["config", "user.email", "peer@gravityforge.local"]);

      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["git"]);

      await sb.writeFile("pushed.txt", "from workspace\n");
      await sb.git(["add", "pushed.txt"]);
      await sb.git(["commit", "-m", "feat: push test"]);

      await invokeRegistryTool(registry, "git.push", { remote: "origin", branch, workspaceRoot: sb.root });
      const remoteLog = (await remoteSb.git(["log", "-1", "--pretty=%s"])).stdout.trim();
      assertEqual(remoteLog, "feat: push test");

      await peerSb.git(["pull", "origin", branch]);
      await peerSb.writeFile("from-peer.txt", "pulled file\n");
      await peerSb.git(["add", "from-peer.txt"]);
      await peerSb.git(["commit", "-m", "feat: peer commit"]);
      await peerSb.git(["push", "origin", branch]);

      await invokeRegistryTool(registry, "git.pull", { remote: "origin", branch, workspaceRoot: sb.root });
      assertEqual(sb.exists("from-peer.txt"), true, "Pulled file must exist on disk after git.pull");
    },
  },
  {
    id: "F14-T1-06",
    tier: 1,
    feature: "F14",
    title: "Git UI panel renders repo state and performs stage + commit via headless Chrome CDP",
    tags: ["roadmap", "git", "ui", "cdp"],
    timeoutMs: 60_000,
    async fn(ctx) {
      assertM4PresentOrFail(ctx.repoRoot, "git");
      const sb = await ctx.createSandbox({
        initGit: true,
        files: { "src/main.ts": "export const count = 1;\n" },
      });
      await sb.writeFile("src/main.ts", "export const count = 2;\n");
      await sb.writeFile("src/new.ts", "export const added = true;\n");

      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      const beforeCount = Number((await sb.git(["rev-list", "--count", "HEAD"])).stdout.trim());

      const ui = await openRoadmapUiSession(ctx, {
        bridgeUrl: bridge.url,
        bridgeCommands: Object.keys(bridge.handlers),
        commands: buildGitDiffTauriCommands(),
        workspaceInfo: bridge.workspaceInfo,
        timeoutMs: 55_000,
      });

      await ui.clickControlByTextOrLabel(/\bgit\b|source control|changes/i);
      await ui.waitForBodyText(/src\/main\.ts|main\.ts/i, 10_000);
      await ui.clickControlByTextOrLabel(/stage all|stage/i);
      await ui.fillInputByPattern(/commit message|summary|message/i, "feat: ui commit");
      await ui.clickControlByTextOrLabel(/^commit$/i);

      await ui.waitForBodyText(/clean|no changes|committed|0 changes/i, 10_000);
      const afterCount = Number((await sb.git(["rev-list", "--count", "HEAD"])).stdout.trim());
      assertEqual(afterCount, beforeCount + 1, "Commit via Git UI must increment HEAD commit count");
      ui.assertNoPageErrors();
    },
  },

  // ==========================================================================
  // F15 — Roadmap 2: Diff/Changes Review UI (6 Tier 1 tests)
  // ==========================================================================
  {
    id: "F15-T1-01",
    tier: 1,
    feature: "F15",
    title: "Diff Review module exists under src/modules/diff/, loads cleanly & passes Cargo check",
    tags: ["roadmap", "diff"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const resolved = await resolveRoadmapModule(ctx.repoRoot, "diff");
      assert(resolved.files.length >= 1, "Expected source files inside src/modules/diff/");
      await assertCargoCheckPasses({ repoRoot: ctx.repoRoot, timeoutMs: 100_000 });
    },
  },
  {
    id: "F15-T1-02",
    tier: 1,
    feature: "F15",
    title: "Workspace-wide modified files inventory detects modified, deleted & untracked files vs HEAD",
    tags: ["roadmap", "diff"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({
        initGit: true,
        files: {
          "a.ts": "export const a = 1;\n",
          "b.ts": "export const b = 1;\n",
          "old.ts": "export const old = true;\n",
        },
      });
      await sb.writeFile("a.ts", "export const a = 2;\nexport const a2 = 3;\n");
      await sb.remove("old.ts");
      await sb.writeFile("new.ts", "export const created = true;\n");

      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);

      const diffMod = await resolveRoadmapModule(ctx.repoRoot, "diff");
      const listFn = resolveCapabilityFn(
        diffMod.exports,
        ["listChanges", "listModifiedFiles", "getWorkspaceChanges", "getChanges", "listDiffFiles"],
        ["diffApi", "api", "default"]
      );
      assert(listFn, "Expected workspace changes listing function in src/modules/diff/");

      const changes = await listFn(sb.root);
      const serialized = JSON.stringify(changes);
      assertIncludes(serialized, "a.ts");
      assertIncludes(serialized, "old.ts");
      assertIncludes(serialized, "new.ts");
      assert(!serialized.includes('"b.ts"'), "Unmodified b.ts should not appear in changed inventory");
    },
  },
  {
    id: "F15-T1-03",
    tier: 1,
    feature: "F15",
    title: "Unified diff & multi-hunk parsing against HEAD produces accurate hunks",
    tags: ["roadmap", "diff"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const baseLines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
      const sb = await ctx.createSandbox({
        initGit: true,
        files: { "multi.ts": baseLines.join("\n") + "\n" },
      });

      const edited = [...baseLines];
      edited[2] = "line 3 MODIFIED_TOP";
      edited[3] = "line 4 MODIFIED_TOP";
      edited[34] = "line 35 MODIFIED_BOTTOM";
      edited[35] = "line 36 MODIFIED_BOTTOM";
      await sb.writeFile("multi.ts", edited.join("\n") + "\n");

      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);

      const diffMod = await resolveRoadmapModule(ctx.repoRoot, "diff");
      const getDiffFn = resolveCapabilityFn(
        diffMod.exports,
        ["getFileDiff", "getDiff", "parseUnifiedDiff", "readFileDiff"],
        ["diffApi", "api", "default"]
      );
      assert(getDiffFn, "Expected file diff / hunk parser function in src/modules/diff/");

      const result = await getDiffFn("multi.ts", sb.root);
      const hunks = result?.hunks ?? [];
      assert(Array.isArray(hunks) && hunks.length === 2, `Expected 2 hunks, got ${hunks.length}`);
      assertIncludes(JSON.stringify(hunks[0]), "MODIFIED_TOP");
      assertIncludes(JSON.stringify(hunks[1]), "MODIFIED_BOTTOM");
    },
  },
  {
    id: "F15-T1-04",
    tier: 1,
    feature: "F15",
    title: "Hunk-level revert preserves other hunks & hunk-level accept stages target hunk",
    tags: ["roadmap", "diff"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const baseLines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
      const sb = await ctx.createSandbox({
        initGit: true,
        files: { "two-hunk.ts": baseLines.join("\n") + "\n" },
      });
      const edited = [...baseLines];
      edited[2] = "line 3 HUNK_ONE";
      edited[35] = "line 36 HUNK_TWO";
      await sb.writeFile("two-hunk.ts", edited.join("\n") + "\n");

      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);

      const diffMod = await resolveRoadmapModule(ctx.repoRoot, "diff");
      const getDiffFn = resolveCapabilityFn(diffMod.exports, ["getFileDiff", "getDiff"], ["diffApi", "api", "default"]);
      const revertHunkFn = resolveCapabilityFn(diffMod.exports, ["revertHunk", "rejectHunk", "discardHunk"], ["diffApi", "api", "default"]);
      const acceptHunkFn = resolveCapabilityFn(diffMod.exports, ["acceptHunk", "stageHunk", "applyHunk"], ["diffApi", "api", "default"]);
      assert(getDiffFn && revertHunkFn && acceptHunkFn, "Expected getFileDiff, revertHunk, acceptHunk in src/modules/diff/");

      const diff = await getDiffFn("two-hunk.ts", sb.root);
      assertEqual(diff.hunks.length, 2);

      await revertHunkFn("two-hunk.ts", diff.hunks[0], sb.root);
      const afterRevert = await sb.readFile("two-hunk.ts");
      assert(!afterRevert.includes("HUNK_ONE"), "Hunk 1 must be reverted on disk");
      assertIncludes(afterRevert, "HUNK_TWO", "Hunk 2 must remain intact on disk");

      const diffAfter = await getDiffFn("two-hunk.ts", sb.root);
      await acceptHunkFn("two-hunk.ts", diffAfter.hunks[0], sb.root);
      const stagedDiff = (await sb.git(["diff", "--cached", "--", "two-hunk.ts"])).stdout;
      assertIncludes(stagedDiff, "HUNK_TWO");
    },
  },
  {
    id: "F15-T1-05",
    tier: 1,
    feature: "F15",
    title: "File-level accept & file-level revert for tracked and untracked files",
    tags: ["roadmap", "diff"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({
        initGit: true,
        files: { "a.ts": "const a = 1;\n", "b.ts": "const b = 1;\n" },
      });
      await sb.writeFile("a.ts", "const a = 99;\n");
      await sb.writeFile("b.ts", "const b = 99;\n");
      await sb.writeFile("scratch.txt", "temp untracked\n");

      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);

      const diffMod = await resolveRoadmapModule(ctx.repoRoot, "diff");
      const acceptFileFn = resolveCapabilityFn(diffMod.exports, ["acceptFile", "stageFile"], ["diffApi", "api", "default"]);
      const revertFileFn = resolveCapabilityFn(diffMod.exports, ["revertFile", "discardFile"], ["diffApi", "api", "default"]);
      assert(acceptFileFn && revertFileFn, "Expected acceptFile and revertFile in src/modules/diff/");

      await acceptFileFn("a.ts", sb.root);
      const cached = (await sb.git(["diff", "--cached", "--name-only"])).stdout;
      assertIncludes(cached, "a.ts");

      await revertFileFn("b.ts", sb.root);
      assertEqual(await sb.readFile("b.ts"), "const b = 1;\n");

      await revertFileFn("scratch.txt", sb.root);
      assertEqual(sb.exists("scratch.txt"), false, "Reverted untracked file must be removed");
    },
  },
  {
    id: "F15-T1-06",
    tier: 1,
    feature: "F15",
    title: "Diff/Changes Review UI renders file list, unified diff hunks & executes accept/revert via CDP",
    tags: ["roadmap", "diff", "ui", "cdp"],
    timeoutMs: 60_000,
    async fn(ctx) {
      assertM4PresentOrFail(ctx.repoRoot, "diff");
      const sb = await ctx.createSandbox({
        initGit: true,
        files: { "src/feature.ts": "export const v = 'old';\n" },
      });
      await sb.writeFile("src/feature.ts", "export const v = 'new_value';\n");

      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());

      const ui = await openRoadmapUiSession(ctx, {
        bridgeUrl: bridge.url,
        bridgeCommands: Object.keys(bridge.handlers),
        commands: buildGitDiffTauriCommands(),
        workspaceInfo: bridge.workspaceInfo,
        timeoutMs: 55_000,
      });

      await ui.clickControlByTextOrLabel(/diff|review|changes/i);
      await ui.waitForBodyText(/feature\.ts/i, 10_000);
      await ui.waitForBodyText(/new_value/i, 10_000);
      await ui.clickControlByTextOrLabel(/accept|stage/i);

      const cached = (await sb.git(["diff", "--cached", "--name-only"])).stdout;
      assertIncludes(cached, "src/feature.ts");
      ui.assertNoPageErrors();
    },
  },

  // ==========================================================================
  // F16 — Roadmap 3: Browser Sidecar (Playwright) (6 Tier 1 tests)
  // ==========================================================================
  {
    id: "F16-T1-01",
    tier: 1,
    feature: "F16",
    title: "Browser sidecar package, Rust supervisor, lib.rs wiring & cargo test",
    tags: ["roadmap", "browser", "rust"],
    timeoutMs: 180_000,
    async fn(ctx) {
      await resolveSidecarEntrypoint(ctx.repoRoot, "sidecars/browser-worker");
      requireFilesExist(ctx.repoRoot, ["src/modules/browser"], "src/modules/browser/");
      assertRustModuleWired(ctx.repoRoot, {
        modName: "browser",
        commandPrefix: "browser",
        requireWindowDestroyHook: true,
      });
      const res = await assertCargoTestsPass({
        repoRoot: ctx.repoRoot,
        filter: "browser",
        minPassed: 1,
        timeoutMs: 150_000,
      });
      assert(res.totalPassed >= 1);
    },
  },
  {
    id: "F16-T1-02",
    tier: 1,
    feature: "F16",
    title: "Sidecar JSON-RPC stdio navigation, DOM/text snapshot & clean exit on stdin EOF",
    tags: ["roadmap", "browser", "sidecar"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const entry = await resolveSidecarEntrypoint(ctx.repoRoot, "sidecars/browser-worker");
      const pageSrv = await startLocalTestHttpServer(ctx, (req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body><h1>GravityForge Test Page</h1><p id='msg'>ready</p></body></html>");
      });

      const marker = `gf-sidecar-${Date.now()}`;
      const client = createJsonRpcStdioClient({
        command: entry.command,
        args: entry.args,
        cwd: entry.sidecarDir,
        env: {
          CHROME_BIN: "/usr/bin/google-chrome",
          PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: "/usr/bin/google-chrome",
          GF_BROWSER_WORKER_TAG: marker,
        },
      });
      ctx.registerCleanup(() => client.forceKill("SIGKILL"));

      const navRes = await client.request("browser.navigate", { url: pageSrv.url }, 20_000);
      assert(!navRes.error, `browser.navigate failed: ${JSON.stringify(navRes.error)}`);
      const pageId = navRes.result?.pageId ?? navRes.result?.id;
      assert(pageId, `Expected pageId in navigate result, got ${JSON.stringify(navRes.result)}`);

      const snapRes = await client.request("browser.snapshot", { pageId }, 15_000);
      assert(!snapRes.error, `browser.snapshot failed: ${JSON.stringify(snapRes.error)}`);
      const snapStr = JSON.stringify(snapRes.result);
      assertIncludes(snapStr, "GravityForge Test Page");
      assertIncludes(snapStr, "ready");

      const exit = await client.closeStdinAndWait(5000);
      assertEqual(exit.code, 0, `Sidecar should exit 0 on stdin EOF, got ${JSON.stringify(exit)}`);
      await assertNoOrphanProcesses(marker, 1500);
    },
  },
  {
    id: "F16-T1-03",
    tier: 1,
    feature: "F16",
    title: "ToolRegistry registers browser.* tools with valid schemas and risk levels",
    tags: ["roadmap", "browser", "tools"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { trMod: _, registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["browser"]);
      const { toolDefinitionSchema } = await loadAgentCoreModules(ctx.repoRoot);

      const browserTools = getToolsByPrefix(registry, "browser.");
      assert(browserTools.length >= 4, `Expected >= 4 browser.* tools, got ${browserTools.length}`);

      for (const def of registry.definitions().filter((d) => d.name.startsWith("browser."))) {
        const parsed = toolDefinitionSchema.safeParse(def);
        assert(parsed.success, `Invalid ToolDefinition for ${def.name}: ${JSON.stringify(parsed.error)}`);
      }

      const readTool = browserTools.find((t) => /snapshot|screenshot|console|network|get/i.test(t.name));
      const writeTool = browserTools.find((t) => /navigate|click|type|fill/i.test(t.name));
      assert(readTool && writeTool, "Expected both read-only and mutating browser.* tools");
      assertEqual(readTool.risk({ pageId: "p1" }), "SAFE");
      const writeRisk = writeTool.risk({ url: "http://127.0.0.1:8080", pageId: "p1", selector: "#btn", text: "hi" });
      assert(writeRisk === "MODERATE" || writeRisk === "DANGEROUS", `Expected >= MODERATE for ${writeTool.name}`);
    },
  },
  {
    id: "F16-T1-04",
    tier: 1,
    feature: "F16",
    title: "Interactive browser form workflow: type, click, DOM update & valid PNG screenshot",
    tags: ["roadmap", "browser", "sidecar"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const entry = await resolveSidecarEntrypoint(ctx.repoRoot, "sidecars/browser-worker");
      const pageSrv = await startLocalTestHttpServer(ctx, (req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <input id="name" type="text" />
          <button id="go" onclick="document.getElementById('out').textContent='Hello ' + document.getElementById('name').value">Go</button>
          <div id="out"></div>
        </body></html>`);
      });

      const client = createJsonRpcStdioClient({
        command: entry.command,
        args: entry.args,
        cwd: entry.sidecarDir,
        env: {
          CHROME_BIN: "/usr/bin/google-chrome",
          PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: "/usr/bin/google-chrome",
        },
      });
      ctx.registerCleanup(() => client.forceKill("SIGKILL"));

      const nav = await client.request("browser.navigate", { url: pageSrv.url }, 20_000);
      const pageId = nav.result?.pageId;
      assert(pageId, "Expected pageId");

      await client.request("browser.type", { pageId, selector: "#name", text: "GravityForge" });
      await client.request("browser.click", { pageId, selector: "#go" });
      const snap = await client.request("browser.snapshot", { pageId });
      assertIncludes(JSON.stringify(snap.result), "Hello GravityForge");

      const shot = await client.request("browser.screenshot", { pageId });
      const rawB64 = shot.result?.base64 ?? shot.result?.data ?? shot.result?.imageBase64 ?? "";
      const cleanB64 = rawB64.replace(/^data:image\/png;base64,/, "");
      const buf = Buffer.from(cleanB64, "base64");
      const hdr = inspectImageHeader(buf);
      assertEqual(hdr.format, "png", "Screenshot must be a valid PNG");
      assert(hdr.width > 0 && hdr.height > 0, "Screenshot PNG must have non-zero dimensions");

      await client.closeStdinAndWait(5000);
    },
  },
  {
    id: "F16-T1-05",
    tier: 1,
    feature: "F16",
    title: "Structured capture of browser console logs & failed 404 network requests",
    tags: ["roadmap", "browser", "sidecar"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const entry = await resolveSidecarEntrypoint(ctx.repoRoot, "sidecars/browser-worker");
      const pageSrv = await startLocalTestHttpServer(ctx, (req, res) => {
        if (req.url === "/missing-404") {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("missing");
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body><script>
          console.log("GF_LOG_OK");
          console.error("GF_ERR_42");
          fetch("/missing-404").catch(() => {});
        </script></body></html>`);
      });

      const client = createJsonRpcStdioClient({
        command: entry.command,
        args: entry.args,
        cwd: entry.sidecarDir,
        env: {
          CHROME_BIN: "/usr/bin/google-chrome",
          PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: "/usr/bin/google-chrome",
        },
      });
      ctx.registerCleanup(() => client.forceKill("SIGKILL"));

      const nav = await client.request("browser.navigate", { url: pageSrv.url }, 20_000);
      const pageId = nav.result?.pageId;
      await new Promise((r) => setTimeout(r, 300));

      const obs = await client.request("browser.snapshot", { pageId, includeConsole: true, includeNetwork: true });
      const consoleRes = obs.result?.console ? obs : await client.request("browser.console", { pageId }).catch(() => obs);
      const netRes = obs.result?.network ? obs : await client.request("browser.network", { pageId }).catch(() => obs);

      const combined = JSON.stringify({ obs: obs.result, console: consoleRes.result, net: netRes.result });
      assertIncludes(combined, "GF_LOG_OK");
      assertIncludes(combined, "GF_ERR_42");
      assertIncludes(combined, "missing-404");
      assertIncludes(combined, "404");

      await client.closeStdinAndWait(5000);
    },
  },
  {
    id: "F16-T1-06",
    tier: 1,
    feature: "F16",
    title: "Browser UI panel renders in Vite app and invokes browser_* Tauri IPC",
    tags: ["roadmap", "browser", "ui", "cdp"],
    timeoutMs: 60_000,
    async fn(ctx) {
      assertM4PresentOrFail(ctx.repoRoot, "browser");
      const sb = await ctx.createSandbox({ initGit: true });
      const wsInfo = makeWorkspaceInfo(sb);
      const ui = await openRoadmapUiSession(ctx, {
        workspaceInfo: wsInfo,
        commands: {
          browser_navigate: (args) => ({
            pageId: "page-1",
            url: args?.url ?? "http://127.0.0.1:9999",
            title: "Mocked Browser Page",
            text: "Snapshot Ready",
          }),
          browser_snapshot: () => ({
            pageId: "page-1",
            title: "Mocked Browser Page",
            text: "Snapshot Ready",
            console: [],
            network: [],
          }),
          browser_list_pages: () => [{ pageId: "page-1", url: "http://127.0.0.1:9999" }],
        },
        timeoutMs: 55_000,
      });

      await ui.clickControlByTextOrLabel(/\bbrowser\b/i);
      await ui.fillInputByPattern(/url|address|https?:\/\//i, "http://127.0.0.1:9999");
      await ui.clickControlByTextOrLabel(/go|navigate|open/i);
      await ui.waitForBodyText(/Mocked Browser Page|Snapshot Ready/i, 10_000);

      const inv = await ui.getInvocations();
      assert(inv.some((c) => c.cmd.startsWith("browser_")), "Expected browser_* IPC invocation");
      ui.assertNoPageErrors();
    },
  },

  // ==========================================================================
  // F17 — Roadmap 4: Vision / OCR (6 Tier 1 tests)
  // ==========================================================================
  {
    id: "F17-T1-01",
    tier: 1,
    feature: "F17",
    title: "Vision Rust module, lib.rs commands, cargo test & vision.* tools",
    tags: ["roadmap", "vision", "rust"],
    timeoutMs: 180_000,
    async fn(ctx) {
      assertRustModuleWired(ctx.repoRoot, { modName: "vision", commandPrefix: "vision" });
      const res = await assertCargoTestsPass({
        repoRoot: ctx.repoRoot,
        filter: "vision",
        minPassed: 1,
        timeoutMs: 150_000,
      });
      assert(res.totalPassed >= 1);

      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["vision"]);
      assert(registry.get("vision.ocr"), "Expected vision.ocr tool in ToolRegistry");
      assert(registry.get("vision.analyze"), "Expected vision.analyze tool in ToolRegistry");
    },
  },
  {
    id: "F17-T1-02",
    tier: 1,
    feature: "F17",
    title: "Image pipeline ingests PNG, JPEG & WebP with accurate dimensions & data URLs",
    tags: ["roadmap", "vision"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const samples = await createFormatSampleImages(sb);
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());

      const visionMod = await resolveRoadmapModule(ctx.repoRoot, "vision");
      const prepareFn = resolveCapabilityFn(
        visionMod.exports,
        ["prepareImage", "ingestImage", "loadImage", "processImage"],
        ["visionApi", "api", "default"]
      );
      assert(prepareFn, "Expected image pipeline function in src/modules/vision/");

      for (const [rel, expectedMime] of [
        [samples.png, "image/png"],
        [samples.jpg, "image/jpeg"],
        [samples.webp, "image/webp"],
      ]) {
        const out = await prepareFn(sb.resolve(rel), { workspaceRoot: sb.root });
        assertEqual(out.width, 320);
        assertEqual(out.height, 160);
        assertEqual(out.mimeType, expectedMime);
        const parsed = parseImageDataUrl(out.base64DataUrl ?? out.dataUrl);
        assertEqual(parsed.valid, true);
      }
    },
  },
  {
    id: "F17-T1-03",
    tier: 1,
    feature: "F17",
    title: "vision.analyze sends multimodal image_url to dedicated Vision provider",
    tags: ["roadmap", "vision", "llm"],
    timeoutMs: 35_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const samples = await createFormatSampleImages(sb);
      const mockVisionLlm = await startMockLlmServer({ mode: "non-agentic" });
      ctx.registerCleanup(() => mockVisionLlm.close());
      mockVisionLlm.enqueue({ content: "Detected dashboard button in layout" });

      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["vision"]);

      const result = await invokeRegistryTool(registry, "vision.analyze", {
        path: samples.png,
        prompt: "Describe UI controls in this image",
        workspaceRoot: sb.root,
        providerBaseUrl: mockVisionLlm.v1Url,
        model: "vision-mock",
      });

      const reqs = mockVisionLlm.getRequests();
      assert(reqs.length >= 1, "Expected multimodal request to Vision LLM");
      assertEqual(reqs[0].hasImages, true);
      assert(reqs[0].imagePartCount >= 1);
      assertMatches(reqs[0].imageUrls[0], /^data:image\//);
      assertIncludes(JSON.stringify(result), "Detected dashboard button");
    },
  },
  {
    id: "F17-T1-04",
    tier: 1,
    feature: "F17",
    title: "vision.ocr extracts known text, confidence & bounding boxes from crisp PNG",
    tags: ["roadmap", "vision", "ocr"],
    timeoutMs: 35_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      await createOcrTextPng(sb, "ocr-target.png", { text: "GRAVITYFORGE 4279" });

      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["vision"]);

      const res = await invokeRegistryTool(registry, "vision.ocr", {
        path: "ocr-target.png",
        workspaceRoot: sb.root,
      });

      const text = String(res?.text ?? "");
      assertIncludes(text.toUpperCase(), "GRAVITYFORGE");
      assertIncludes(text, "4279");
      assert(typeof res?.confidence === "number" && res.confidence > 0, "Expected positive OCR confidence");
      const blocks = res?.blocks ?? res?.lines ?? [];
      assert(Array.isArray(blocks) && blocks.length >= 1, "Expected non-empty OCR bounding box blocks");
      const box = blocks[0].bbox ?? blocks[0];
      assert((box.width ?? box.w) > 0 && (box.height ?? box.h) > 0, "Expected positive bbox dimensions");
    },
  },
  {
    id: "F17-T1-05",
    tier: 1,
    feature: "F17",
    title: "Multi-region OCR preserves vertical ordering of separated bounding boxes",
    tags: ["roadmap", "vision", "ocr"],
    timeoutMs: 35_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      await createMultiRegionOcrPng(sb, "multi-region.png", {
        headerText: "HEADER_ALPHA",
        footerText: "FOOTER_OMEGA",
      });

      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["vision"]);

      const res = await invokeRegistryTool(registry, "vision.ocr", {
        path: "multi-region.png",
        workspaceRoot: sb.root,
      });
      const blocks = res?.blocks ?? res?.lines ?? [];
      const headerBlock = blocks.find((b) => String(b.text ?? "").includes("HEADER"));
      const footerBlock = blocks.find((b) => String(b.text ?? "").includes("FOOTER"));
      assert(headerBlock && footerBlock, `Expected HEADER and FOOTER blocks, got ${JSON.stringify(blocks)}`);

      const headerY = (headerBlock.bbox ?? headerBlock).y;
      const footerY = (footerBlock.bbox ?? footerBlock).y;
      assert(footerY > headerY, `Expected footer y (${footerY}) > header y (${headerY})`);
    },
  },
  {
    id: "F17-T1-06",
    tier: 1,
    feature: "F17",
    title: "Vision UI panel renders OCR & analysis results via vision_* Tauri IPC",
    tags: ["roadmap", "vision", "ui", "cdp"],
    timeoutMs: 60_000,
    async fn(ctx) {
      assertM4PresentOrFail(ctx.repoRoot, "vision");
      const sb = await ctx.createSandbox();
      await createOcrTextPng(sb, "ui-shot.png", { text: "UI_OCR_99" });
      const wsInfo = makeWorkspaceInfo(sb);

      const ui = await openRoadmapUiSession(ctx, {
        workspaceInfo: wsInfo,
        commands: {
          vision_ocr: () => ({
            text: "UI_OCR_99",
            confidence: 0.98,
            blocks: [{ text: "UI_OCR_99", bbox: { x: 10, y: 10, width: 200, height: 40 }, confidence: 0.98 }],
          }),
          vision_analyze: () => ({
            summary: "Vision UI Mock Analysis OK",
            model: "vision-mock",
          }),
        },
        timeoutMs: 55_000,
      });

      await ui.clickControlByTextOrLabel(/\bvision\b|ocr/i);
      await ui.fillInputByPattern(/image|path|file/i, "ui-shot.png");
      await ui.clickControlByTextOrLabel(/ocr|extract|analyze|run/i);
      await ui.waitForBodyText(/UI_OCR_99|Vision UI Mock Analysis OK/i, 10_000);

      const inv = await ui.getInvocations();
      assert(inv.some((c) => c.cmd.startsWith("vision_")), "Expected vision_* Tauri IPC invocation");
      ui.assertNoPageErrors();
    },
  },

  // ==========================================================================
  // F18 — Roadmap 5: Persistent Memory / RAG (6 Tier 1 tests)
  // ==========================================================================
  {
    id: "F18-T1-01",
    tier: 1,
    feature: "F18",
    title: "Rust memory:: module passes cargo test & SQLite WAL+FTS5 persists across reopen",
    tags: ["roadmap", "memory", "sqlite", "rust"],
    timeoutMs: 180_000,
    async fn(ctx) {
      assertRustModuleWired(ctx.repoRoot, { modName: "memory", commandPrefix: "memory" });
      await assertCargoTestsPass({
        repoRoot: ctx.repoRoot,
        filter: "memory::",
        minPassed: 1,
        timeoutMs: 150_000,
      });

      const db = ctx.createSqlite();
      initGravityForgeSchema(db);
      const handlers = createSqliteIpcHandlers(db);
      const entry = handlers.memory_store({
        scope: "workspace",
        workspaceRoot: "/tmp/gf-mem-ws",
        title: "Persistence Rule",
        content: "SQLite persistence preserves memories across restarts",
      });
      db.reopen();
      const hits = handlers.memory_search({ query: "persisting", workspaceRoot: "/tmp/gf-mem-ws" });
      assertEqual(hits.length, 1);
      assertEqual(hits[0].id, entry.id);

      const cliRows = await db.queryCli("SELECT id, title FROM memory_entries;");
      assertEqual(cliRows.length, 1);
      assertEqual(cliRows[0].id, entry.id);
    },
  },
  {
    id: "F18-T1-02",
    tier: 1,
    feature: "F18",
    title: "memory.store tool via AgentEngine + ToolRegistry + mock-llm-server persists scoped entry",
    tags: ["roadmap", "memory", "agent"],
    timeoutMs: 40_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({ initGit: true });
      const db = ctx.createSqlite();
      initGravityForgeSchema(db);
      const ipc = createSqliteIpcHandlers(db);
      installTauriBridgeForTest(ctx, ipc);

      const { AgentEngine, ApprovalManager } = await loadAgentCoreModules(ctx.repoRoot);
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["memory"]);
      const storeTool = registry.get("memory.store") ?? registry.get("memory.save");
      assert(storeTool, "Expected memory.store (or memory.save) tool in ToolRegistry");

      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());
      mockLlm.enqueue({
        toolCalls: [
          {
            id: "call_mem_1",
            name: storeTool.name,
            arguments: {
              scope: "workspace",
              title: "API Convention",
              content: "Always validate payloads with Zod schemas",
            },
          },
        ],
      });
      mockLlm.enqueue({ content: "Stored API convention in persistent memory." });

      const engine = new AgentEngine("Remember our Zod convention", "AUTONOMOUS", {
        runner: createMockLlmTurnRunner(mockLlm.v1Url),
        registry,
        approvals: new ApprovalManager(() => {}),
        workspace: createSandboxWorkspaceInfo(sb),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      const memObs = task.observations.find((o) => o.tool === storeTool.name);
      assert(memObs && memObs.status === "success", `Expected successful ${storeTool.name} observation`);
      const rows = ipc.memory_list({});
      assert(rows.some((r) => r.content.includes("Zod schemas")), "Memory entry must persist in SQLite");
    },
  },
  {
    id: "F18-T1-03",
    tier: 1,
    feature: "F18",
    title: "memory.search returns ranked relevant hits with Porter stemming across scopes",
    tags: ["roadmap", "memory"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const db = ctx.createSqlite();
      initGravityForgeSchema(db);
      const ipc = createSqliteIpcHandlers(db);
      installTauriBridgeForTest(ctx, ipc);

      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["memory"]);
      const storeTool = registry.get("memory.store") ?? registry.get("memory.save");
      const searchTool = registry.get("memory.search") ?? registry.get("memory.query");
      assert(storeTool && searchTool, "Expected memory.store and memory.search tools");

      await invokeRegistryTool(registry, storeTool.name, {
        scope: "workspace",
        workspaceRoot: sb.root,
        title: "Query Optimization",
        content: "SQLite query optimization uses covering indexes",
      });
      await invokeRegistryTool(registry, storeTool.name, {
        scope: "long_term",
        title: "Cache Optimization",
        content: "Memory optimization reduces GC pauses",
      });
      await invokeRegistryTool(registry, storeTool.name, {
        scope: "session",
        workspaceRoot: sb.root,
        title: "Unrelated Note",
        content: "Pineapple pizza recipe for lunch",
      });

      const res = await invokeRegistryTool(registry, searchTool.name, {
        query: "optimizing",
        workspaceRoot: sb.root,
        limit: 10,
      });
      const serialized = JSON.stringify(res);
      assertIncludes(serialized, "covering indexes");
      assertIncludes(serialized, "GC pauses");
      assert(!serialized.includes("Pineapple"), "Unrelated entry should be excluded");
    },
  },
  {
    id: "F18-T1-04",
    tier: 1,
    feature: "F18",
    title: "Workspace indexer indexes valid source & doc files while skipping .git and node_modules",
    tags: ["roadmap", "memory", "rag"],
    timeoutMs: 35_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({
        initGit: true,
        files: {
          "src/auth.ts": "export function verifyJwtToken() { return 'AUTH_JWT_SENTINEL'; }\n",
          "docs/guide.md": "# Deployment Guide\nRun build script `DEPLOY_GUIDE_SENTINEL`.\n",
          "node_modules/pkg/index.js": "const hidden = 'SECRET_NOISE_NM';\n",
        },
      });
      await sb.writeFile(".git/hooks/pre-commit", "#!/bin/sh\necho SECRET_NOISE_GIT\n");

      const db = ctx.createSqlite();
      initGravityForgeSchema(db);
      const ipc = createSqliteIpcHandlers(db);
      installTauriBridgeForTest(ctx, ipc);

      const { registry, loadedModules } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["memory"]);
      const indexFn = resolveCapabilityFn(
        loadedModules.memory.exports,
        ["indexWorkspace", "indexDirectory", "reindexWorkspace"],
        ["memoryApi", "indexer", "api", "default"]
      );
      const searchFn = resolveCapabilityFn(
        loadedModules.memory.exports,
        ["searchMemory", "search", "query"],
        ["memoryApi", "api", "default"]
      );
      assert(indexFn || registry.get("memory.index_workspace"), "Expected workspace indexer in memory module");

      if (registry.get("memory.index_workspace")) {
        await invokeRegistryTool(registry, "memory.index_workspace", { workspaceRoot: sb.root });
      } else {
        await indexFn(sb.root);
      }

      const authHits = searchFn
        ? await searchFn({ query: "AUTH_JWT_SENTINEL", workspaceRoot: sb.root })
        : await invokeRegistryTool(registry, "memory.search", { query: "AUTH_JWT_SENTINEL", workspaceRoot: sb.root });
      assertIncludes(JSON.stringify(authHits), "AUTH_JWT_SENTINEL");

      const nmHits = searchFn
        ? await searchFn({ query: "SECRET_NOISE_NM", workspaceRoot: sb.root })
        : await invokeRegistryTool(registry, "memory.search", { query: "SECRET_NOISE_NM", workspaceRoot: sb.root });
      assertEqual((Array.isArray(nmHits) ? nmHits : nmHits?.results ?? []).length, 0, "node_modules must be skipped");

      const gitHits = searchFn
        ? await searchFn({ query: "SECRET_NOISE_GIT", workspaceRoot: sb.root })
        : await invokeRegistryTool(registry, "memory.search", { query: "SECRET_NOISE_GIT", workspaceRoot: sb.root });
      assertEqual((Array.isArray(gitHits) ? gitHits : gitHits?.results ?? []).length, 0, ".git must be skipped");
    },
  },
  {
    id: "F18-T1-05",
    tier: 1,
    feature: "F18",
    title: "ContextBuilder + AgentEngineOptions.memoryRetriever auto-retrieves memory into outgoing LLM messages",
    tags: ["roadmap", "memory", "agent"],
    timeoutMs: 35_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({ initGit: true });
      const db = ctx.createSqlite();
      initGravityForgeSchema(db);
      const ipc = createSqliteIpcHandlers(db);
      ipc.memory_store({
        scope: "workspace",
        workspaceRoot: sb.root,
        title: "Database Policy",
        content: "RAG_POLICY_TOKEN_7788: always wrap multi-step writes in IMMEDIATE transactions",
      });
      installTauriBridgeForTest(ctx, ipc);

      const { AgentEngine, ApprovalManager } = await loadAgentCoreModules(ctx.repoRoot);
      const { registry, loadedModules } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["memory"]);
      const retrieverFactory = resolveCapabilityFn(
        loadedModules.memory.exports,
        ["createMemoryRetriever", "memoryRetriever", "retrieveContext"],
        ["memoryApi", "api", "default"]
      );
      assert(retrieverFactory, "Expected memoryRetriever capability in src/modules/memory/");

      const maybeRetriever = await retrieverFactory({ workspaceRoot: sb.root, search: ipc.memory_search });
      const memoryRetriever =
        typeof maybeRetriever === "function"
          ? maybeRetriever
          : async (goal, workspace) => await retrieverFactory(goal, workspace);

      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());
      mockLlm.enqueue({ content: "Acknowledged transaction policy." });

      const engine = new AgentEngine("Check our database transaction policy", "AUTONOMOUS", {
        runner: createMockLlmTurnRunner(mockLlm.v1Url),
        registry,
        approvals: new ApprovalManager(() => {}),
        workspace: createSandboxWorkspaceInfo(sb),
        memoryRetriever,
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      const reqs = mockLlm.getRequests();
      assert(reqs.length >= 1);
      const outgoing = JSON.stringify(reqs[0].body.messages);
      assertIncludes(outgoing, "RAG_POLICY_TOKEN_7788");
      const systemMsgs = reqs[0].body.messages.filter((m) => m.role === "system");
      const uniqueContents = new Set(systemMsgs.map((m) => m.content));
      assertEqual(systemMsgs.length, uniqueContents.size, "System messages must not be duplicated");
    },
  },
  {
    id: "F18-T1-06",
    tier: 1,
    feature: "F18",
    title: "Memory UI CRUD persists across browser reload via Vite dev + CDP + sqlite-bridge",
    tags: ["roadmap", "memory", "ui", "cdp"],
    timeoutMs: 60_000,
    async fn(ctx) {
      assertM4PresentOrFail(ctx.repoRoot, "memory");
      const sb = await ctx.createSandbox({ initGit: true });
      const db = ctx.createSqlite();
      initGravityForgeSchema(db);
      const handlers = createSqliteIpcHandlers(db);
      const bridge = await startTauriBridgeServer(handlers);
      ctx.registerCleanup(() => bridge.close());

      const ui = await openRoadmapUiSession(ctx, {
        bridgeUrl: bridge.url,
        bridgeCommands: Object.keys(handlers),
        workspaceInfo: makeWorkspaceInfo(sb),
        timeoutMs: 55_000,
      });

      await ui.clickControlByTextOrLabel(/\bmemory\b|knowledge/i);
      await ui.fillInputByPattern(/title/i, "UI Memory Title");
      await ui.fillInputByPattern(/content|note|body|memory/i, "PERSISTENT_UI_FACT_901");
      await ui.clickControlByTextOrLabel(/save|add|store|create/i);
      await ui.waitForBodyText(/PERSISTENT_UI_FACT_901/, 10_000);

      await ui.reload();
      await ui.clickControlByTextOrLabel(/\bmemory\b|knowledge/i);
      await ui.waitForBodyText(/PERSISTENT_UI_FACT_901/, 10_000);

      await ui.clickControlByTextOrLabel(/delete|remove/i);
      await ui.reload();
      await ui.clickControlByTextOrLabel(/\bmemory\b|knowledge/i);
      const bodyText = await ui.browser.evaluate(() => document.body.innerText);
      assert(!bodyText.includes("PERSISTENT_UI_FACT_901"), "Deleted memory must stay deleted after reload");
      ui.assertNoPageErrors();
    },
  },

  // ==========================================================================
  // F19 — Roadmap 6: Sub-agents (6 Tier 1 tests)
  // ==========================================================================
  {
    id: "F19-T1-01",
    tier: 1,
    feature: "F19",
    title: "subagent.spawn creates isolated child AgentEngine task persisted in SQLite with parent_task_id",
    tags: ["roadmap", "subagents", "sqlite"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({ initGit: true });
      const db = ctx.createSqlite();
      initGravityForgeSchema(db);
      const ipc = createSqliteIpcHandlers(db);
      installTauriBridgeForTest(ctx, ipc);

      await loadSubagentModuleOrFail(ctx.repoRoot);
      const { AgentEngine, ApprovalManager } = await loadAgentCoreModules(ctx.repoRoot);
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["subagents"]);
      assert(registry.get("subagent.spawn"), "Expected subagent.spawn tool in ToolRegistry");

      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());
      mockLlm.enqueue({
        toolCalls: [{ id: "call_spawn_1", name: "subagent.spawn", arguments: { goal: "Inspect README", writePaths: ["docs/out.md"] } }],
      });
      mockLlm.enqueue({ content: "Child task finished cleanly." });
      mockLlm.enqueue({ content: "Parent orchestrated child task." });

      const engine = new AgentEngine("Delegate README inspection", "AUTONOMOUS", {
        runner: createMockLlmTurnRunner(mockLlm.v1Url),
        registry,
        approvals: new ApprovalManager(() => {}),
        workspace: createSandboxWorkspaceInfo(sb),
      });
      const parentTask = await engine.run();
      assertEqual(parentTask.status, "COMPLETED");

      db.reopen();
      const tasks = ipc.db_list_tasks();
      const child = tasks.find((t) => t.parentTaskId === parentTask.id);
      assert(child, `Expected persisted child task with parentTaskId=${parentTask.id}`);
    },
  },
  {
    id: "F19-T1-02",
    tier: 1,
    feature: "F19",
    title: "Multi-instance AgentEngine registry isolates >= 2 concurrent tasks",
    tags: ["roadmap", "subagents", "agent"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await loadSubagentModuleOrFail(ctx.repoRoot);
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());

      const storeMod = await importTs("src/agent/agentStore.ts", ctx.repoRoot);
      const srcText = fs.readFileSync(path.join(ctx.repoRoot, "src/agent/agentStore.ts"), "utf8");
      assert(
        !/let\s+engine\s*:\s*AgentEngine\s*\|\s*null\s*=\s*null/.test(srcText),
        "agentStore.ts must replace singleton 'let engine: AgentEngine | null' with multi-instance Map<taskId, AgentEngine>"
      );

      const sb = await ctx.createSandbox({ initGit: true, files: { "a.ts": "a\n", "b.ts": "b\n" } });
      const { AgentEngine, ApprovalManager, ToolRegistry } = await loadAgentCoreModules(ctx.repoRoot);
      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());

      mockLlm.enqueue({ toolCalls: [{ id: "c_a", name: "fs.write", arguments: { path: "a.ts", content: "A_DONE", expectedContent: "a\n" } }] });
      mockLlm.enqueue({ toolCalls: [{ id: "c_b", name: "fs.write", arguments: { path: "b.ts", content: "B_DONE", expectedContent: "b\n" } }] });
      mockLlm.enqueue({ content: "Result A" });
      mockLlm.enqueue({ content: "Result B" });

      const ws = createSandboxWorkspaceInfo(sb);
      const e1 = new AgentEngine("Update a.ts", "AUTONOMOUS", {
        runner: createMockLlmTurnRunner(mockLlm.v1Url),
        registry: new ToolRegistry(),
        approvals: new ApprovalManager(() => {}),
        workspace: ws,
      });
      const e2 = new AgentEngine("Update b.ts", "AUTONOMOUS", {
        runner: createMockLlmTurnRunner(mockLlm.v1Url),
        registry: new ToolRegistry(),
        approvals: new ApprovalManager(() => {}),
        workspace: ws,
      });

      const [t1, t2] = await Promise.all([e1.run(), e2.run()]);
      assert(t1.id !== t2.id, "Concurrent tasks must have distinct IDs");
      assert(storeMod.useAgentStore, "useAgentStore must export cleanly");
      assert(t1.finalResult !== t2.finalResult || t1.observations.length > 0);
    },
  },
  {
    id: "F19-T1-03",
    tier: 1,
    feature: "F19",
    title: "Disjoint path leases allow concurrent sub-agent execution and release leases on completion",
    tags: ["roadmap", "subagents"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const subMod = await loadSubagentModuleOrFail(ctx.repoRoot);
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());

      const sb = await ctx.createSandbox({ initGit: true });
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["subagents"]);
      const ManagerClass = subMod.mod.SubagentManager ?? subMod.mod.default;
      assert(ManagerClass || registry.get("subagent.spawn"), "Expected SubagentManager or subagent.spawn");

      const mockLlm = await startMockLlmServer({ mode: "non-agentic" });
      ctx.registerCleanup(() => mockLlm.close());
      mockLlm.enqueue({ delayMs: 120, content: "Alpha finished" });
      mockLlm.enqueue({ delayMs: 120, content: "Beta finished" });
      mockLlm.enqueue({ content: "Alpha reacquired" });

      const mgr = typeof ManagerClass === "function"
        ? new ManagerClass({ runnerFactory: () => createMockLlmTurnRunner(mockLlm.v1Url), workspace: createSandboxWorkspaceInfo(sb) })
        : null;

      if (mgr?.spawn) {
        const [r1, r2] = await Promise.all([
          mgr.spawn({ goal: "Task Alpha", writePaths: ["src/alpha/**"] }),
          mgr.spawn({ goal: "Task Beta", writePaths: ["src/beta/**"] }),
        ]);
        assertEqual(r1.status, "COMPLETED");
        assertEqual(r2.status, "COMPLETED");
        const r3 = await mgr.spawn({ goal: "Task Alpha 2", writePaths: ["src/alpha/**"] });
        assertEqual(r3.status, "COMPLETED", "Lease on src/alpha/** must be released after completion");
      } else {
        const res1 = await invokeRegistryTool(registry, "subagent.spawn", { goal: "Alpha", writePaths: ["src/alpha/**"] });
        const res2 = await invokeRegistryTool(registry, "subagent.spawn", { goal: "Beta", writePaths: ["src/beta/**"] });
        assert(res1 && res2);
      }
    },
  },
  {
    id: "F19-T1-04",
    tier: 1,
    feature: "F19",
    title: "Child completion summary propagates to parent AgentEngine turn & LLM messages",
    tags: ["roadmap", "subagents", "agent"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await loadSubagentModuleOrFail(ctx.repoRoot);
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());

      const sb = await ctx.createSandbox({ initGit: true });
      const { AgentEngine, ApprovalManager } = await loadAgentCoreModules(ctx.repoRoot);
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["subagents"]);

      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());
      mockLlm.enqueue({
        toolCalls: [{ id: "sp_1", name: "subagent.spawn", arguments: { goal: "Compute token summary" } }],
      });
      mockLlm.enqueue({ content: "CHILD_SUMMARY_SENTINEL_404" });
      mockLlm.enqueue({ content: "Parent received child summary." });

      const engine = new AgentEngine("Run child and report", "AUTONOMOUS", {
        runner: createMockLlmTurnRunner(mockLlm.v1Url),
        registry,
        approvals: new ApprovalManager(() => {}),
        workspace: createSandboxWorkspaceInfo(sb),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      const lastReq = mockLlm.getRequests().at(-1);
      assertIncludes(JSON.stringify(lastReq.body.messages), "CHILD_SUMMARY_SENTINEL_404");
    },
  },
  {
    id: "F19-T1-05",
    tier: 1,
    feature: "F19",
    title: "Rust local_runtime::tests verifies --parallel support and subagent.* tools exist",
    tags: ["roadmap", "subagents", "rust"],
    timeoutMs: 180_000,
    async fn(ctx) {
      await loadSubagentModuleOrFail(ctx.repoRoot);
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["subagents"]);
      assert(registry.get("subagent.spawn"), "Expected subagent.spawn in ToolRegistry");

      const res = await assertCargoTestsPass({
        repoRoot: ctx.repoRoot,
        filter: "local_runtime::",
        minPassed: 1,
        timeoutMs: 150_000,
      });
      assert(res.totalPassed >= 1);
    },
  },
  {
    id: "F19-T1-06",
    tier: 1,
    feature: "F19",
    title: "Sub-agents UI renders parent-child hierarchy, status & path leases in Vite dev + CDP",
    tags: ["roadmap", "subagents", "ui", "cdp"],
    timeoutMs: 60_000,
    async fn(ctx) {
      assertM4PresentOrFail(ctx.repoRoot, "subagents");
      const sb = await ctx.createSandbox({ initGit: true });
      const db = ctx.createSqlite();
      initGravityForgeSchema(db);
      const handlers = createSqliteIpcHandlers(db);
      const session = handlers.db_create_session({ title: "Parent Session", workspaceRoot: sb.root });
      handlers.db_save_task({
        id: "parent-1",
        sessionId: session.id,
        goal: "Refactor API module",
        mode: "AGENT",
        status: "RUNNING",
      });
      handlers.db_save_task({
        id: "child-1",
        sessionId: session.id,
        parentTaskId: "parent-1",
        goal: "Write unit tests for auth",
        mode: "AUTONOMOUS",
        status: "COMPLETED",
        modifiedFiles: ["src/auth.test.ts"],
      });
      handlers.setLeases("child-1", ["src/auth.test.ts"]);

      const bridge = await startTauriBridgeServer(handlers);
      ctx.registerCleanup(() => bridge.close());

      const ui = await openRoadmapUiSession(ctx, {
        bridgeUrl: bridge.url,
        bridgeCommands: Object.keys(handlers),
        workspaceInfo: makeWorkspaceInfo(sb),
        timeoutMs: 55_000,
      });

      await ui.clickControlByTextOrLabel(/sub-?agents?|agents/i);
      await ui.waitForBodyText(/Write unit tests for auth|child-1/i, 10_000);
      await ui.waitForBodyText(/COMPLETED|src\/auth\.test\.ts/i, 10_000);
      ui.assertNoPageErrors();
    },
  },

  // ==========================================================================
  // F20 — Roadmap 7: Plugins / MCP (6 Tier 1 tests)
  // ==========================================================================
  {
    id: "F20-T1-01",
    tier: 1,
    feature: "F20",
    title: "MCP Rust module, lib.rs commands, WindowEvent::Destroyed shutdown & cargo test",
    tags: ["roadmap", "mcp", "rust"],
    timeoutMs: 180_000,
    async fn(ctx) {
      requireFilesExist(ctx.repoRoot, ["src/modules/mcp"], "src/modules/mcp/");
      assertRustModuleWired(ctx.repoRoot, {
        modName: "mcp",
        commandPrefix: "mcp",
        requireWindowDestroyHook: true,
      });
      const res = await assertCargoTestsPass({
        repoRoot: ctx.repoRoot,
        filter: "mcp",
        minPassed: 1,
        timeoutMs: 150_000,
      });
      assert(res.totalPassed >= 1);
    },
  },
  {
    id: "F20-T1-02",
    tier: 1,
    feature: "F20",
    title: "ToolRegistry registerMany registers mcp.<server>.<tool> <=64 chars & unregisterByPrefix removes cleanly",
    tags: ["roadmap", "mcp", "tools"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const mcp = await startMockMcpServer();
      ctx.registerCleanup(() => mcp.close());
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());

      const { registry, loadedModules } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["mcp"]);
      assert(typeof registry.registerMany === "function", "ToolRegistry must implement registerMany()");
      assert(typeof registry.unregisterByPrefix === "function", "ToolRegistry must implement unregisterByPrefix()");

      const connectFn = resolveCapabilityFn(
        loadedModules.mcp.exports,
        ["connectMcpServer", "connectHttpServer", "connectServer", "registerMcpServer"],
        ["mcpApi", "mcpManager", "api", "default"]
      );
      assert(connectFn, "Expected MCP connection helper in src/modules/mcp/");

      const initialCoreCount = registry.list().length;
      await connectFn({ id: "mock", url: mcp.mcpUrl, transport: "http", registry });

      const mcpTools = getToolsByPrefix(registry, "mcp.mock.");
      assert(mcpTools.length >= 2, `Expected >= 2 mcp.mock.* tools, got ${mcpTools.length}`);
      for (const tool of mcpTools) {
        assertMatches(tool.name, /^[a-zA-Z0-9_.-]{1,64}$/);
      }
      assert(registry.get("mcp.mock.echo_tool"), "Expected mcp.mock.echo_tool");
      assert(registry.get("mcp.mock.add_numbers"), "Expected mcp.mock.add_numbers");

      registry.unregisterByPrefix("mcp.mock.");
      assertEqual(getToolsByPrefix(registry, "mcp.mock.").length, 0);
      assertEqual(registry.list().length, initialCoreCount, "Core tools must remain intact after unregisterByPrefix");
    },
  },
  {
    id: "F20-T1-03",
    tier: 1,
    feature: "F20",
    title: "End-to-end AgentEngine + mock-llm-server + mock-mcp-server (HTTP) executes add_numbers",
    tags: ["roadmap", "mcp", "agent"],
    timeoutMs: 40_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({ initGit: true });
      const mcp = await startMockMcpServer();
      ctx.registerCleanup(() => mcp.close());
      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());

      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { AgentEngine, ApprovalManager } = await loadAgentCoreModules(ctx.repoRoot);
      const { registry, loadedModules } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["mcp"]);

      const connectFn = resolveCapabilityFn(
        loadedModules.mcp.exports,
        ["connectMcpServer", "connectHttpServer", "connectServer"],
        ["mcpApi", "mcpManager", "api", "default"]
      );
      assert(connectFn, "Expected MCP connection helper in src/modules/mcp/");
      await connectFn({ id: "mock", url: mcp.mcpUrl, transport: "http", registry });

      mockLlm.enqueue({
        toolCalls: [{ id: "call_mcp_1", name: "mcp.mock.add_numbers", arguments: { a: 17, b: 25 } }],
      });
      mockLlm.enqueue({ content: "The sum from MCP add_numbers is 42." });

      const engine = new AgentEngine("Use MCP add_numbers to add 17 and 25", "AUTONOMOUS", {
        runner: createMockLlmTurnRunner(mockLlm.v1Url),
        registry,
        approvals: new ApprovalManager(() => {}),
        workspace: createSandboxWorkspaceInfo(sb),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      const calls = mcp.getCalls().filter((c) => c.method === "tools/call");
      assertEqual(calls.length, 1);
      assertEqual(calls[0].toolName, "add_numbers");
      assertIncludes(JSON.stringify(task.observations), "42");
    },
  },
  {
    id: "F20-T1-04",
    tier: 1,
    feature: "F20",
    title: "Stdio MCP lifecycle (initialize -> tools/call -> resources/read -> disconnect) via mock-mcp-server",
    tags: ["roadmap", "mcp", "stdio"],
    timeoutMs: 35_000,
    async fn(ctx) {
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const mcpMod = await resolveRoadmapModule(ctx.repoRoot, "mcp");

      const connectStdio = resolveCapabilityFn(
        mcpMod.exports,
        ["connectStdioMcp", "connectMcpServer", "createStdioClient", "connectServer"],
        ["mcpApi", "mcpManager", "api", "default"]
      );
      assert(connectStdio, "Expected stdio MCP client in src/modules/mcp/");

      const mcpScript = path.join(ctx.repoRoot, "tests", "e2e", "fixtures", "mock-mcp-server.mjs");
      const client = await connectStdio({
        id: "mock-stdio",
        transport: "stdio",
        command: process.execPath,
        args: ["--no-warnings", mcpScript, "--stdio"],
      });
      ctx.registerCleanup(async () => {
        if (typeof client?.close === "function") await client.close();
        else if (typeof client?.disconnect === "function") await client.disconnect();
      });

      const tools = await client.listTools();
      assert(JSON.stringify(tools).includes("echo_tool"));

      const echoRes = await client.callTool("echo_tool", { message: "hello" });
      assertIncludes(JSON.stringify(echoRes), "hello");

      const resources = await client.listResources();
      assertIncludes(JSON.stringify(resources), "mock://readme");

      const readRes = await client.readResource("mock://readme");
      assertIncludes(JSON.stringify(readRes), "GravityForge Mock MCP Resource");

      if (typeof client.close === "function") await client.close();
      else if (typeof client.disconnect === "function") await client.disconnect();
    },
  },
  {
    id: "F20-T1-05",
    tier: 1,
    feature: "F20",
    title: "Valid versioned plugin manifest with explicit capabilities passes manifest gate",
    tags: ["roadmap", "mcp", "plugins"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const mcpMod = await resolveRoadmapModule(ctx.repoRoot, "mcp");
      const validateManifest = resolveCapabilityFn(
        mcpMod.exports,
        ["validatePluginManifest", "parsePluginManifest", "verifyManifest"],
        ["manifestGate", "mcpApi", "api", "default"]
      );
      assert(validateManifest, "Expected plugin manifest gate validator in src/modules/mcp/");

      const manifest = {
        name: "gravityforge-sample-plugin",
        version: "1.2.0",
        compatibleVersion: "^1.0.0",
        permissions: ["mcp:tools:read"],
        mcpServer: {
          id: "sample",
          transport: "http",
          url: "http://127.0.0.1:4100/mcp",
        },
      };

      const res = await validateManifest(manifest);
      assert(res && res.valid !== false, `Valid manifest must pass gate, got ${JSON.stringify(res)}`);
    },
  },
  {
    id: "F20-T1-06",
    tier: 1,
    feature: "F20",
    title: "Plugins/MCP UI renders server list, mcp.* tools & connect/refresh actions via mcp_* IPC",
    tags: ["roadmap", "mcp", "ui", "cdp"],
    timeoutMs: 60_000,
    async fn(ctx) {
      assertM4PresentOrFail(ctx.repoRoot, "mcp");
      const sb = await ctx.createSandbox({ initGit: true });
      const ui = await openRoadmapUiSession(ctx, {
        workspaceInfo: makeWorkspaceInfo(sb),
        commands: {
          mcp_list_servers: () => [
            { id: "mock", name: "Mock MCP", transport: "http", url: "http://127.0.0.1:4001/mcp", connected: true },
          ],
          mcp_list_tools: () => [
            { name: "mcp.mock.echo_tool", description: "Echo tool" },
            { name: "mcp.mock.add_numbers", description: "Add numbers" },
          ],
          mcp_refresh_tools: () => [
            { name: "mcp.mock.echo_tool", description: "Echo tool" },
          ],
          mcp_connect_server: () => ({ id: "mock", connected: true }),
        },
        timeoutMs: 55_000,
      });

      await ui.clickControlByTextOrLabel(/\bmcp\b|plugins/i);
      await ui.waitForBodyText(/Mock MCP|mcp\.mock\.echo_tool/i, 10_000);
      await ui.clickControlByTextOrLabel(/refresh|reconnect|sync/i);

      const inv = await ui.getInvocations();
      assert(inv.some((c) => c.cmd.startsWith("mcp_")), "Expected mcp_* Tauri IPC invocation");
      ui.assertNoPageErrors();
    },
  },
]);

function assertM4PresentOrFail(repoRoot, moduleName) {
  requireFilesExist(repoRoot, [`src/modules/${moduleName}`], `src/modules/${moduleName}/`);
}
