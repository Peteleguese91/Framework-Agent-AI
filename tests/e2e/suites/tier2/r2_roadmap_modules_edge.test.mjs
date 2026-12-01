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
  assertRejects,
} from "../../fixtures/test-contracts.mjs";
import { startMockLlmServer } from "../../fixtures/mock-llm-server.mjs";
import { startMockMcpServer } from "../../fixtures/mock-mcp-server.mjs";
import { getFreePort } from "../../fixtures/workspace-sandbox.mjs";
import {
  importTs,
  resolveRoadmapModule,
  resolveCapabilityFn,
  requireFilesExist,
  withNodeTauriGlobals,
} from "../../helpers/roadmap/ts-loader.mjs";
import {
  resolveSidecarEntrypoint,
  createJsonRpcStdioClient,
  assertNoOrphanProcesses,
} from "../../helpers/roadmap/process-probes.mjs";
import {
  createOversizedPng,
  createBlankPng,
  createCorruptImageSamples,
  parseImageDataUrl,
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
} from "../../helpers/roadmap/agent-harness.mjs";
import { openRoadmapUiSession } from "../../helpers/roadmap/ui-harness.mjs";
import {
  loadRegistryWithRoadmapModules,
  getToolsByPrefix,
  invokeRegistryTool,
  loadAgentCoreModules,
  loadSubagentModuleOrFail,
  installTauriBridgeForTest,
} from "../../helpers/roadmap/roadmap-contracts.mjs";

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
  // F14 — Roadmap 1: Git UI & Tools (6 Tier 2 edge/negative tests)
  // ==========================================================================
  {
    id: "F14-T2-01",
    tier: 2,
    feature: "F14",
    title: "Non-git workspace handled gracefully by Git module API & Git UI",
    tags: ["roadmap", "git", "edge", "ui", "cdp"],
    timeoutMs: 60_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({ initGit: false, files: { "notes.txt": "plain\n" } });
      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);

      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["git"]);
      const status = await invokeRegistryTool(registry, "git.status", { workspaceRoot: sb.root });
      assertEqual(status.isRepo, false, "Non-git workspace must report isRepo=false without throwing");

      const ui = await openRoadmapUiSession(ctx, {
        bridgeUrl: bridge.url,
        bridgeCommands: Object.keys(bridge.handlers),
        commands: buildGitDiffTauriCommands(),
        workspaceInfo: bridge.workspaceInfo,
        timeoutMs: 55_000,
      });
      await ui.clickControlByTextOrLabel(/\bgit\b|source control/i);
      await ui.waitForBodyText(/not a git|no git repository|initialize/i, 10_000);
      ui.assertNoPageErrors();
    },
  },
  {
    id: "F14-T2-02",
    tier: 2,
    feature: "F14",
    title: "Force push (--force, -f, --force-with-lease) classified DANGEROUS and blocked unapproved",
    tags: ["roadmap", "git", "security", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());

      const { analyzeCommandRisk, ApprovalManager } = await loadAgentCoreModules(ctx.repoRoot);
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["git"]);

      for (const flag of ["--force", "-f", "--force-with-lease"]) {
        const risk = analyzeCommandRisk("git", ["push", flag, "origin", "main"]);
        assertEqual(risk.risk, "DANGEROUS", `git push ${flag} must be DANGEROUS`);
      }

      const pushTool = registry.get("git.push");
      assert(pushTool, "Expected git.push tool in ToolRegistry");
      const checked = registry.validate("git.push", { remote: "origin", branch: "main", force: true });
      assertEqual(checked.risk, "DANGEROUS");

      const approvals = new ApprovalManager(() => {});
      assertEqual(approvals.requiresApproval("AGENT", "DANGEROUS"), true);
      assertEqual(approvals.requiresApproval("AUTONOMOUS", "DANGEROUS"), true);

      await assertRejects(
        () => invokeRegistryTool(registry, "git.push", { remote: "origin", branch: "main", force: true }, { mode: "AGENT", approved: false }),
        /approv|denied|reject|danger/i,
        "Unapproved force git.push must reject"
      );
    },
  },
  {
    id: "F14-T2-03",
    tier: 2,
    feature: "F14",
    title: "Empty commit message and nothing-staged commit rejected cleanly",
    tags: ["roadmap", "git", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({ initGit: true, files: { "a.txt": "1\n" } });
      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["git"]);

      const beforeCount = Number((await sb.git(["rev-list", "--count", "HEAD"])).stdout.trim());
      await assertRejects(
        () => invokeRegistryTool(registry, "git.commit", { message: "", workspaceRoot: sb.root }),
        /.+/
      );
      await assertRejects(
        () => invokeRegistryTool(registry, "git.commit", { message: "   \n ", workspaceRoot: sb.root }),
        /.+/
      );
      await assertRejects(
        () => invokeRegistryTool(registry, "git.commit", { message: "valid msg", workspaceRoot: sb.root }),
        /nothing|staged|clean|empty/i
      );
      const afterCount = Number((await sb.git(["rev-list", "--count", "HEAD"])).stdout.trim());
      assertEqual(afterCount, beforeCount);
    },
  },
  {
    id: "F14-T2-04",
    tier: 2,
    feature: "F14",
    title: "Path traversal & symlink escape rejected in git.stage, git.unstage & git.diff",
    tags: ["roadmap", "git", "security", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const outside = await ctx.createSandbox({ initGit: false, files: { "secret.txt": "OUTSIDE_SECRET" } });
      const sb = await ctx.createSandbox({ initGit: true, files: { "ok.txt": "ok\n" } });
      fs.symlinkSync(outside.resolve("secret.txt"), path.join(sb.root, "leak.txt"));

      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["git"]);

      for (const badPath of ["../secret.txt", "/etc/passwd", "leak.txt"]) {
        await assertRejects(
          () => invokeRegistryTool(registry, "git.stage", { paths: [badPath], workspaceRoot: sb.root }),
          /escape|outside|symlink|invalid|path|traversal/i,
          `git.stage must reject '${badPath}'`
        );
        await assertRejects(
          () => invokeRegistryTool(registry, "git.unstage", { paths: [badPath], workspaceRoot: sb.root }),
          /escape|outside|symlink|invalid|path|traversal/i,
          `git.unstage must reject '${badPath}'`
        );
        await assertRejects(
          () => invokeRegistryTool(registry, "git.diff", { path: badPath, workspaceRoot: sb.root }),
          /escape|outside|symlink|invalid|path|traversal/i,
          `git.diff must reject '${badPath}'`
        );
      }
    },
  },
  {
    id: "F14-T2-05",
    tier: 2,
    feature: "F14",
    title: "Detached HEAD & merge conflict surfaced cleanly without crashing",
    tags: ["roadmap", "git", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({ initGit: true, files: { "conflict.txt": "base\n" } });
      const mainBranch = (await sb.git(["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
      await sb.git(["checkout", "-b", "side"]);
      await sb.writeFile("conflict.txt", "side change\n");
      await sb.git(["add", "conflict.txt"]);
      await sb.git(["commit", "-m", "side"]);

      await sb.git(["checkout", mainBranch]);
      await sb.writeFile("conflict.txt", "main change\n");
      await sb.git(["add", "conflict.txt"]);
      await sb.git(["commit", "-m", "main"]);

      // Detached HEAD check
      await sb.git(["checkout", "--detach", "HEAD"]);
      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["git"]);

      const detachedStatus = await invokeRegistryTool(registry, "git.status", { workspaceRoot: sb.root });
      assertEqual(detachedStatus.isRepo, true);

      // Re-attach and induce merge conflict
      await sb.git(["checkout", mainBranch]);
      await sb.git(["merge", "side"], { allowFailure: true });
      const conflictStatus = await invokeRegistryTool(registry, "git.status", { workspaceRoot: sb.root });
      const serialized = JSON.stringify(conflictStatus);
      assertIncludes(serialized, "conflict.txt");
    },
  },
  {
    id: "F14-T2-06",
    tier: 2,
    feature: "F14",
    title: "Invalid branch ref names & checkout blocked on conflicting dirty working tree",
    tags: ["roadmap", "git", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({ initGit: true, files: { "shared.txt": "v1\n" } });
      const mainBranch = (await sb.git(["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
      await sb.git(["checkout", "-b", "other"]);
      await sb.writeFile("shared.txt", "v2-other\n");
      await sb.git(["add", "shared.txt"]);
      await sb.git(["commit", "-m", "other"]);
      await sb.git(["checkout", mainBranch]);
      await sb.writeFile("shared.txt", "dirty-local-edit\n");

      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);
      const { registry, loadedModules } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["git"]);
      const checkoutFn = resolveCapabilityFn(loadedModules.git.exports, ["checkout", "checkoutBranch"], ["gitApi", "api", "default"]);

      for (const badName of ["bad..name", "a b", ""]) {
        await assertRejects(async () => {
          if (registry.get("git.create_branch")) {
            await invokeRegistryTool(registry, "git.create_branch", { name: badName, workspaceRoot: sb.root });
          } else {
            await checkoutFn(badName, true);
          }
        }, /.+/);
      }

      await assertRejects(async () => {
        if (registry.get("git.checkout")) {
          await invokeRegistryTool(registry, "git.checkout", { name: "other", workspaceRoot: sb.root });
        } else {
          await checkoutFn("other", false);
        }
      }, /.+/);
      assertEqual(await sb.readFile("shared.txt"), "dirty-local-edit\n");
    },
  },

  // ==========================================================================
  // F15 — Roadmap 2: Diff/Changes Review UI (6 Tier 2 edge/negative tests)
  // ==========================================================================
  {
    id: "F15-T2-01",
    tier: 2,
    feature: "F15",
    title: "Clean workspace produces empty diff state in API & Diff Review UI",
    tags: ["roadmap", "diff", "edge", "ui", "cdp"],
    timeoutMs: 60_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({ initGit: true, files: { "clean.ts": "export const ok = 1;\n" } });
      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);

      const diffMod = await resolveRoadmapModule(ctx.repoRoot, "diff");
      const listFn = resolveCapabilityFn(diffMod.exports, ["listChanges", "listModifiedFiles", "getWorkspaceChanges"], ["diffApi", "api", "default"]);
      assert(listFn, "Expected listChanges in src/modules/diff/");
      const changes = await listFn(sb.root);
      assertEqual(Array.isArray(changes) ? changes.length : changes?.files?.length ?? 0, 0);

      const ui = await openRoadmapUiSession(ctx, {
        bridgeUrl: bridge.url,
        bridgeCommands: Object.keys(bridge.handlers),
        commands: buildGitDiffTauriCommands(),
        workspaceInfo: bridge.workspaceInfo,
        timeoutMs: 55_000,
      });
      await ui.clickControlByTextOrLabel(/diff|review|changes/i);
      await ui.waitForBodyText(/no changes|clean|0 files|nothing to review/i, 10_000);
      ui.assertNoPageErrors();
    },
  },
  {
    id: "F15-T2-02",
    tier: 2,
    feature: "F15",
    title: "Binary file diff handled safely without UTF-8 corruption or crash",
    tags: ["roadmap", "diff", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({ initGit: true });
      await sb.writeFile("logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x01]));
      await sb.git(["add", "logo.png"]);
      await sb.git(["commit", "-m", "add binary"]);
      await sb.writeFile("logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xfe, 0x02]));

      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);

      const diffMod = await resolveRoadmapModule(ctx.repoRoot, "diff");
      const getDiffFn = resolveCapabilityFn(diffMod.exports, ["getFileDiff", "getDiff"], ["diffApi", "api", "default"]);
      assert(getDiffFn, "Expected getFileDiff in src/modules/diff/");

      const res = await getDiffFn("logo.png", sb.root);
      assertEqual(res.isBinary, true, "Binary file diff must flag isBinary=true");
      assertEqual((res.hunks ?? []).length, 0, "Binary file should not emit text hunks");
    },
  },
  {
    id: "F15-T2-03",
    tier: 2,
    feature: "F15",
    title: "Stale / conflicting hunk revert rejected without corrupting disk content",
    tags: ["roadmap", "diff", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({ initGit: true, files: { "stale.ts": "a\nb\nc\n" } });
      await sb.writeFile("stale.ts", "a\nV1_EDIT\nc\n");

      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);

      const diffMod = await resolveRoadmapModule(ctx.repoRoot, "diff");
      const getDiffFn = resolveCapabilityFn(diffMod.exports, ["getFileDiff", "getDiff"], ["diffApi", "api", "default"]);
      const revertHunkFn = resolveCapabilityFn(diffMod.exports, ["revertHunk", "rejectHunk", "discardHunk"], ["diffApi", "api", "default"]);
      assert(getDiffFn && revertHunkFn, "Expected getFileDiff and revertHunk in src/modules/diff/");

      const v1Diff = await getDiffFn("stale.ts", sb.root);
      assert(v1Diff.hunks.length === 1);

      // Mutate file on disk to V2 so V1 hunk is stale
      await sb.writeFile("stale.ts", "a\nV2_CURRENT_DISK\nc\n");
      await assertRejects(
        () => revertHunkFn("stale.ts", v1Diff.hunks[0], sb.root),
        /stale|mismatch|conflict|apply|context/i,
        "Reverting stale V1 hunk against V2 file must reject"
      );
      assertEqual(await sb.readFile("stale.ts"), "a\nV2_CURRENT_DISK\nc\n");
    },
  },
  {
    id: "F15-T2-04",
    tier: 2,
    feature: "F15",
    title: "CRLF (\\r\\n) & no-trailing-newline diff and hunk revert preserve exact bytes",
    tags: ["roadmap", "diff", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const original = "first\r\nsecond\r\nlast_no_nl";
      const sb = await ctx.createSandbox({ initGit: true, files: { "crlf.txt": original } });
      await sb.writeFile("crlf.txt", "first\r\nsecond\r\nlast_edited");

      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);

      const diffMod = await resolveRoadmapModule(ctx.repoRoot, "diff");
      const getDiffFn = resolveCapabilityFn(diffMod.exports, ["getFileDiff", "getDiff"], ["diffApi", "api", "default"]);
      const revertHunkFn = resolveCapabilityFn(diffMod.exports, ["revertHunk", "rejectHunk", "discardHunk"], ["diffApi", "api", "default"]);
      assert(getDiffFn && revertHunkFn);

      const diff = await getDiffFn("crlf.txt", sb.root);
      assert(diff.hunks.length >= 1);
      await revertHunkFn("crlf.txt", diff.hunks[0], sb.root);

      const diskBytes = await fsp.readFile(sb.resolve("crlf.txt"), "utf8");
      assertEqual(diskBytes, original, "Exact CRLF and missing trailing newline bytes must be restored");
    },
  },
  {
    id: "F15-T2-05",
    tier: 2,
    feature: "F15",
    title: "Path traversal & symlink escape rejected by diff, accept & revert",
    tags: ["roadmap", "diff", "security", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const outside = await ctx.createSandbox({ initGit: false, files: { "secret.txt": "OUTSIDE" } });
      const sb = await ctx.createSandbox({ initGit: true, files: { "ok.txt": "ok\n" } });
      fs.symlinkSync(outside.resolve("secret.txt"), path.join(sb.root, "escape-link.txt"));

      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);

      const diffMod = await resolveRoadmapModule(ctx.repoRoot, "diff");
      const getDiffFn = resolveCapabilityFn(diffMod.exports, ["getFileDiff", "getDiff"], ["diffApi", "api", "default"]);
      const acceptFileFn = resolveCapabilityFn(diffMod.exports, ["acceptFile", "stageFile"], ["diffApi", "api", "default"]);
      const revertFileFn = resolveCapabilityFn(diffMod.exports, ["revertFile", "discardFile"], ["diffApi", "api", "default"]);
      assert(getDiffFn && acceptFileFn && revertFileFn);

      for (const bad of ["../secret.txt", "/etc/passwd", "escape-link.txt"]) {
        await assertRejects(() => getDiffFn(bad, sb.root), /escape|outside|symlink|traversal|invalid/i);
        await assertRejects(() => acceptFileFn(bad, sb.root), /escape|outside|symlink|traversal|invalid/i);
        await assertRejects(() => revertFileFn(bad, sb.root), /escape|outside|symlink|traversal|invalid/i);
      }
      assertEqual(await outside.readFile("secret.txt"), "OUTSIDE");
    },
  },
  {
    id: "F15-T2-06",
    tier: 2,
    feature: "F15",
    title: "Large multi-file (30 files) & >500 changed lines diff bounding & UI stability",
    tags: ["roadmap", "diff", "edge", "ui", "cdp"],
    timeoutMs: 60_000,
    async fn(ctx) {
      const files = {};
      for (let i = 0; i < 30; i += 1) {
        files[`src/f${i}.ts`] = `export const v${i} = 1;\n`;
      }
      files["src/big.ts"] = Array.from({ length: 600 }, (_, i) => `export const l${i} = ${i};`).join("\n") + "\n";

      const sb = await ctx.createSandbox({ initGit: true, files });
      for (let i = 0; i < 30; i += 1) {
        await sb.writeFile(`src/f${i}.ts`, `export const v${i} = 2;\n`);
      }
      await sb.writeFile(
        "src/big.ts",
        Array.from({ length: 600 }, (_, i) => `export const l${i} = ${i + 1000};`).join("\n") + "\n"
      );

      const bridge = await startGitDiffBridge(sb);
      ctx.registerCleanup(() => bridge.close());
      installTauriBridgeForTest(ctx, bridge.handlers);

      const diffMod = await resolveRoadmapModule(ctx.repoRoot, "diff");
      const listFn = resolveCapabilityFn(diffMod.exports, ["listChanges", "listModifiedFiles"], ["diffApi", "api", "default"]);
      const getDiffFn = resolveCapabilityFn(diffMod.exports, ["getFileDiff", "getDiff"], ["diffApi", "api", "default"]);
      assert(listFn && getDiffFn);

      const changes = await listFn(sb.root);
      assert(changes.length >= 31, `Expected >= 31 changed files, got ${changes.length}`);
      const bigDiff = await getDiffFn("src/big.ts", sb.root);
      assert(bigDiff.hunks.length >= 1);

      const ui = await openRoadmapUiSession(ctx, {
        bridgeUrl: bridge.url,
        bridgeCommands: Object.keys(bridge.handlers),
        commands: buildGitDiffTauriCommands(),
        workspaceInfo: bridge.workspaceInfo,
        timeoutMs: 55_000,
      });
      await ui.clickControlByTextOrLabel(/diff|review|changes/i);
      await ui.waitForBodyText(/f0\.ts|big\.ts/i, 10_000);
      ui.assertNoPageErrors();
    },
  },

  // ==========================================================================
  // F16 — Roadmap 3: Browser Sidecar (Playwright) (6 Tier 2 edge tests)
  // ==========================================================================
  {
    id: "F16-T2-01",
    tier: 2,
    feature: "F16",
    title: "Sidecar stdio resilience to malformed JSON, invalid RPC & unknown methods",
    tags: ["roadmap", "browser", "sidecar", "edge"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const entry = await resolveSidecarEntrypoint(ctx.repoRoot, "sidecars/browser-worker");
      const pageSrv = await startLocalTestHttpServer(ctx, (req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<h1>Alive After Errors</h1>");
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

      // 1. Malformed JSON -> -32700
      client.sendRaw("{broken-json\n");
      // 2. Invalid request (missing method) -> -32600
      client.sendRaw('{"jsonrpc":"2.0","id":101}\n');
      // 3. Unknown method -> -32601
      const unk = await client.request("browser.no_such_method", {}, 10_000);
      assertEqual(unk.error?.code, -32601, "Unknown method must return -32601");

      // Sidecar must remain alive and serve valid navigation
      const nav = await client.request("browser.navigate", { url: pageSrv.url }, 20_000);
      assert(!nav.error && nav.result?.pageId, "Sidecar must recover and navigate cleanly");
      await client.closeStdinAndWait(5000);
    },
  },
  {
    id: "F16-T2-02",
    tier: 2,
    feature: "F16",
    title: "URL safety policy rejects file:// & javascript: and handles unreachable/timeout URLs",
    tags: ["roadmap", "browser", "security", "edge"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const entry = await resolveSidecarEntrypoint(ctx.repoRoot, "sidecars/browser-worker");
      const closedPort = await getFreePort();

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

      const fileRes = await client.request("browser.navigate", { url: "file:///etc/passwd" }, 10_000);
      assert(fileRes.error, "file:// URL must be rejected");

      const jsRes = await client.request("browser.navigate", { url: "javascript:alert(1)" }, 10_000);
      assert(jsRes.error, "javascript: URL must be rejected");

      const connRefused = await client.request(
        "browser.navigate",
        { url: `http://127.0.0.1:${closedPort}/`, timeoutMs: 3000 },
        10_000
      );
      assert(connRefused.error, "Closed port navigation must return structured error");

      await client.closeStdinAndWait(5000);
    },
  },
  {
    id: "F16-T2-03",
    tier: 2,
    feature: "F16",
    title: "Unknown pageId & missing DOM selector return structured errors without breaking open page",
    tags: ["roadmap", "browser", "edge"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const entry = await resolveSidecarEntrypoint(ctx.repoRoot, "sidecars/browser-worker");
      const pageSrv = await startLocalTestHttpServer(ctx, (req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<p id='stable'>STABLE_PAGE</p>");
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
      assert(pageId);

      const badPage = await client.request("browser.snapshot", { pageId: "missing-page-999" }, 10_000);
      assert(badPage.error, "Unknown pageId must return structured RPC error");

      const badSelector = await client.request(
        "browser.click",
        { pageId, selector: "#nonexistent-selector", timeoutMs: 1500 },
        10_000
      );
      assert(badSelector.error, "Missing selector must return structured RPC error");

      const stillOk = await client.request("browser.snapshot", { pageId }, 10_000);
      assert(!stillOk.error);
      assertIncludes(JSON.stringify(stillOk.result), "STABLE_PAGE");

      await client.closeStdinAndWait(5000);
    },
  },
  {
    id: "F16-T2-04",
    tier: 2,
    feature: "F16",
    title: "AGENT mode approval gating blocks rejected browser.navigate mutations",
    tags: ["roadmap", "browser", "security", "edge"],
    timeoutMs: 40_000,
    async fn(ctx) {
      let targetHits = 0;
      const targetSrv = await startLocalTestHttpServer(ctx, (req, res) => {
        targetHits += 1;
        res.writeHead(200);
        res.end("ok");
      });

      const sb = await ctx.createSandbox({ initGit: true });
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());

      const { AgentEngine, ApprovalManager } = await loadAgentCoreModules(ctx.repoRoot);
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["browser"]);
      const navTool = registry.get("browser.navigate");
      assert(navTool, "Expected browser.navigate in ToolRegistry");

      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());
      mockLlm.enqueue({
        toolCalls: [{ id: "call_nav_1", name: "browser.navigate", arguments: { url: targetSrv.url } }],
      });
      mockLlm.enqueue({ content: "Navigation rejected by user." });

      const events = [];
      let approvals;
      approvals = new ApprovalManager((req) => {
        setTimeout(() => approvals.resolve(req.id, "REJECT"), 10);
      });

      const engine = new AgentEngine("Open target page", "AGENT", {
        runner: createMockLlmTurnRunner(mockLlm.v1Url),
        registry,
        approvals,
        workspace: createSandboxWorkspaceInfo(sb),
        onEvent: (e) => events.push(e),
      });

      const task = await engine.run();
      assert(events.some((e) => e.name === "agent.approval.requested"), "Approval must be requested in AGENT mode");
      const navObs = task.observations.find((o) => o.tool === "browser.navigate");
      assertEqual(navObs?.status, "error");
      assertIncludes(navObs?.error ?? navObs?.summary ?? "", "rejected");
      assertEqual(targetHits, 0, "Rejected browser.navigate must NOT hit target HTTP server");
    },
  },
  {
    id: "F16-T2-05",
    tier: 2,
    feature: "F16",
    title: "Sidecar SIGKILL crash & AgentEngine.stop() onStop cleanup leave zero orphan Chrome PIDs",
    tags: ["roadmap", "browser", "sidecar", "edge"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const entry = await resolveSidecarEntrypoint(ctx.repoRoot, "sidecars/browser-worker");
      const pageSrv = await startLocalTestHttpServer(ctx, (req, res) => {
        res.writeHead(200);
        res.end("<h1>Kill Test</h1>");
      });

      const marker = `gf-kill-test-${Date.now()}`;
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

      const nav = await client.request("browser.navigate", { url: pageSrv.url }, 20_000);
      assert(nav.result?.pageId);

      // Verify AgentEngine.stop() invokes onStop cleanly + forceKill leaves zero orphans
      const { AgentEngine, ApprovalManager, ToolRegistry } = await loadAgentCoreModules(ctx.repoRoot);
      const sb = await ctx.createSandbox({ initGit: true });
      const mockLlm = await startMockLlmServer({ mode: "non-agentic" });
      ctx.registerCleanup(() => mockLlm.close());
      mockLlm.enqueue({ delayMs: 5000, content: "late" });

      let stopHookRan = false;
      const engine = new AgentEngine("Stop test", "AUTONOMOUS", {
        runner: createMockLlmTurnRunner(mockLlm.v1Url),
        registry: new ToolRegistry(),
        approvals: new ApprovalManager(() => {}),
        workspace: createSandboxWorkspaceInfo(sb),
        onStop: async () => {
          stopHookRan = true;
          await client.forceKill("SIGKILL");
        },
      });

      const runPromise = engine.run();
      await new Promise((r) => setTimeout(r, 150));
      await engine.stop();
      const stoppedTask = await runPromise;
      assertEqual(stopHookRan, true);
      assertEqual(stoppedTask.status, "CANCELLED");

      await assertNoOrphanProcesses(marker, 2000);
    },
  },
  {
    id: "F16-T2-06",
    tier: 2,
    feature: "F16",
    title: "Multi-page pageId isolation & double-close boundary",
    tags: ["roadmap", "browser", "sidecar", "edge"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const entry = await resolveSidecarEntrypoint(ctx.repoRoot, "sidecars/browser-worker");
      const pageSrv = await startLocalTestHttpServer(ctx, (req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        if (req.url === "/a") res.end("<h1>PAGE_ALPHA_CONTENT</h1>");
        else res.end("<h1>PAGE_BETA_CONTENT</h1>");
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

      const navA = await client.request("browser.navigate", { url: `${pageSrv.url}/a` }, 20_000);
      const navB = await client.request("browser.navigate", { url: `${pageSrv.url}/b` }, 20_000);
      const pageA = navA.result?.pageId;
      const pageB = navB.result?.pageId;
      assert(pageA && pageB && pageA !== pageB, "Distinct pageIds required for concurrent pages");

      const snapA = await client.request("browser.snapshot", { pageId: pageA });
      const snapB = await client.request("browser.snapshot", { pageId: pageB });
      assertIncludes(JSON.stringify(snapA.result), "PAGE_ALPHA_CONTENT");
      assert(!JSON.stringify(snapA.result).includes("PAGE_BETA_CONTENT"));
      assertIncludes(JSON.stringify(snapB.result), "PAGE_BETA_CONTENT");

      const close1 = await client.request("browser.close", { pageId: pageA });
      assert(!close1.error, "First close must succeed");
      const close2 = await client.request("browser.close", { pageId: pageA });
      assert(close2.error, "Second close on same pageId must return clean error");

      const snapBAfter = await client.request("browser.snapshot", { pageId: pageB });
      assertIncludes(JSON.stringify(snapBAfter.result), "PAGE_BETA_CONTENT");

      await client.closeStdinAndWait(5000);
    },
  },

  // ==========================================================================
  // F17 — Roadmap 4: Vision / OCR (6 Tier 2 edge/negative tests)
  // ==========================================================================
  {
    id: "F17-T2-01",
    tier: 2,
    feature: "F17",
    title: "Workspace confinement rejects traversal, outside absolute paths & symlink escapes",
    tags: ["roadmap", "vision", "security", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const outside = await ctx.createSandbox({ initGit: false });
      await createBlankPng(outside, "outside.png", { width: 100, height: 100 });
      const sb = await ctx.createSandbox();
      fs.symlinkSync(outside.resolve("outside.png"), path.join(sb.root, "link-outside.png"));

      const mockLlm = await startMockLlmServer({ mode: "non-agentic" });
      ctx.registerCleanup(() => mockLlm.close());

      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["vision"]);

      for (const badPath of ["../../etc/passwd", outside.resolve("outside.png"), "link-outside.png"]) {
        await assertRejects(
          () => invokeRegistryTool(registry, "vision.ocr", { path: badPath, workspaceRoot: sb.root }),
          /escape|outside|symlink|confinement|workspace|invalid/i
        );
        await assertRejects(
          () =>
            invokeRegistryTool(registry, "vision.analyze", {
              path: badPath,
              prompt: "Describe",
              workspaceRoot: sb.root,
              providerBaseUrl: mockLlm.v1Url,
            }),
          /escape|outside|symlink|confinement|workspace|invalid/i
        );
      }
      assertEqual(mockLlm.getRequests().length, 0, "Rejected paths must never trigger LLM call");
    },
  },
  {
    id: "F17-T2-02",
    tier: 2,
    feature: "F17",
    title: "Corrupt PNG, 0-byte file & spoofed .jpg text fail cleanly without panic",
    tags: ["roadmap", "vision", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const corrupt = await createCorruptImageSamples(sb);
      const mockLlm = await startMockLlmServer({ mode: "non-agentic" });
      ctx.registerCleanup(() => mockLlm.close());

      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["vision"]);

      for (const bad of [corrupt.empty, corrupt.corrupt, corrupt.fakeJpg]) {
        await assertRejects(
          () => invokeRegistryTool(registry, "vision.ocr", { path: bad, workspaceRoot: sb.root }),
          /.+/
        );
        await assertRejects(
          () =>
            invokeRegistryTool(registry, "vision.analyze", {
              path: bad,
              prompt: "Describe",
              workspaceRoot: sb.root,
              providerBaseUrl: mockLlm.v1Url,
            }),
          /.+/
        );
      }
      assertEqual(mockLlm.getRequests().length, 0);
    },
  },
  {
    id: "F17-T2-03",
    tier: 2,
    feature: "F17",
    title: "Oversized 3840x2160 4K PNG is downscaled before multimodal LLM call",
    tags: ["roadmap", "vision", "edge"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      await createOversizedPng(sb, "4k.png", { width: 3840, height: 2160 });

      const mockLlm = await startMockLlmServer({ mode: "non-agentic" });
      ctx.registerCleanup(() => mockLlm.close());
      mockLlm.enqueue({ content: "Downscaled 4K analyzed" });

      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["vision"]);

      await invokeRegistryTool(registry, "vision.analyze", {
        path: "4k.png",
        prompt: "Check resolution",
        workspaceRoot: sb.root,
        providerBaseUrl: mockLlm.v1Url,
      });

      const reqs = mockLlm.getRequests();
      assert(reqs.length === 1 && reqs[0].hasImages);
      const parsed = parseImageDataUrl(reqs[0].imageUrls[0]);
      assertEqual(parsed.valid, true);
      assert(
        Math.max(parsed.width, parsed.height) <= 2048,
        `Expected downscaled max dimension <= 2048, got ${parsed.width}x${parsed.height}`
      );
    },
  },
  {
    id: "F17-T2-04",
    tier: 2,
    feature: "F17",
    title: "Blank solid-white #FFFFFF PNG OCR returns empty text & zero spurious blocks",
    tags: ["roadmap", "vision", "ocr", "edge"],
    timeoutMs: 35_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      await createBlankPng(sb, "blank.png", { width: 400, height: 200 });

      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["vision"]);

      const res = await invokeRegistryTool(registry, "vision.ocr", {
        path: "blank.png",
        workspaceRoot: sb.root,
      });
      assertEqual(String(res?.text ?? "").trim(), "", "Blank image must yield empty OCR text");
      const blocks = res?.blocks ?? res?.lines ?? [];
      assertEqual(blocks.length, 0, "Blank image must yield 0 OCR blocks");
    },
  },
  {
    id: "F17-T2-05",
    tier: 2,
    feature: "F17",
    title: "Missing image file & unsupported .txt extension return explicit errors",
    tags: ["roadmap", "vision", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({ files: { "notes.txt": "plain text\n" } });
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["vision"]);

      await assertRejects(
        () => invokeRegistryTool(registry, "vision.ocr", { path: "missing.png", workspaceRoot: sb.root }),
        /not found|enoent|missing|exist/i
      );
      await assertRejects(
        () => invokeRegistryTool(registry, "vision.ocr", { path: "notes.txt", workspaceRoot: sb.root }),
        /unsupported|format|extension|image/i
      );
    },
  },
  {
    id: "F17-T2-06",
    tier: 2,
    feature: "F17",
    title: "Independent Vision provider 401 auth failure & 503 outage fail cleanly without leaking API key",
    tags: ["roadmap", "vision", "security", "edge"],
    timeoutMs: 35_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      await createBlankPng(sb, "img.png", { width: 120, height: 80 });
      const secret = "vision-secret-xyz-987";

      const mockLlm = await startMockLlmServer({ mode: "non-agentic", requireApiKey: secret });
      ctx.registerCleanup(() => mockLlm.close());

      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["vision"]);

      const err401 = await assertRejects(
        () =>
          invokeRegistryTool(registry, "vision.analyze", {
            path: "img.png",
            prompt: "Analyze",
            workspaceRoot: sb.root,
            providerBaseUrl: mockLlm.v1Url,
            apiKey: "wrong-key",
          }),
        /.+/
      );
      assert(!String(err401.message).includes(secret), "Error must never leak real API key");

      mockLlm.setFault({ status: 503, message: "Vision upstream unavailable" });
      const err503 = await assertRejects(
        () =>
          invokeRegistryTool(registry, "vision.analyze", {
            path: "img.png",
            prompt: "Analyze",
            workspaceRoot: sb.root,
            providerBaseUrl: mockLlm.v1Url,
            apiKey: secret,
          }),
        /.+/
      );
      assert(!String(err503.message).includes(secret), "503 error must never leak API key");
    },
  },

  // ==========================================================================
  // F18 — Roadmap 5: Persistent Memory / RAG (6 Tier 2 edge tests)
  // ==========================================================================
  {
    id: "F18-T2-01",
    tier: 2,
    feature: "F18",
    title: "Empty/whitespace queries and missing memory ID delete handled gracefully",
    tags: ["roadmap", "memory", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const db = ctx.createSqlite();
      initGravityForgeSchema(db);
      const ipc = createSqliteIpcHandlers(db);
      installTauriBridgeForTest(ctx, ipc);

      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["memory"]);
      const searchTool = registry.get("memory.search") ?? registry.get("memory.query");
      const deleteTool = registry.get("memory.delete") ?? registry.get("memory.remove");
      assert(searchTool && deleteTool, "Expected memory.search and memory.delete in ToolRegistry");

      for (const q of ["", "   \t\n"]) {
        const res = await invokeRegistryTool(registry, searchTool.name, { query: q, workspaceRoot: sb.root });
        const list = Array.isArray(res) ? res : res?.results ?? [];
        assertEqual(list.length, 0);
      }

      const delRes = await invokeRegistryTool(registry, deleteTool.name, { id: "nonexistent-id-999" });
      assert(delRes !== undefined, "Deleting missing ID must return controlled response without throwing");
    },
  },
  {
    id: "F18-T2-02",
    tier: 2,
    feature: "F18",
    title: "FTS5 special syntax characters sanitized without SQLite syntax errors",
    tags: ["roadmap", "memory", "sqlite", "edge"],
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
      assert(storeTool && searchTool);

      await invokeRegistryTool(registry, storeTool.name, {
        scope: "workspace",
        workspaceRoot: sb.root,
        title: "Auth v2",
        content: "auth/v2: token-check (beta) handler",
      });

      const adversarialQueries = ['"unclosed', "foo* OR (bar:baz)", "NEAR(a b)", "NOT - : ()", "AND OR"];
      for (const q of adversarialQueries) {
        const res = await invokeRegistryTool(registry, searchTool.name, { query: q, workspaceRoot: sb.root });
        assert(res !== undefined, `Adversarial FTS5 query '${q}' must not throw syntax error`);
      }

      const tokenHit = await invokeRegistryTool(registry, searchTool.name, {
        query: "token-check",
        workspaceRoot: sb.root,
      });
      assertIncludes(JSON.stringify(tokenHit), "token-check");
    },
  },
  {
    id: "F18-T2-03",
    tier: 2,
    feature: "F18",
    title: "Memory upsert & workspace re-index idempotency replaces stale chunks without duplicates",
    tags: ["roadmap", "memory", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({ files: { "src/mod.ts": "export const marker = 'old_token_alpha';\n" } });
      const db = ctx.createSqlite();
      initGravityForgeSchema(db);
      const ipc = createSqliteIpcHandlers(db);
      installTauriBridgeForTest(ctx, ipc);

      const { registry, loadedModules } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["memory"]);
      const indexFn = resolveCapabilityFn(loadedModules.memory.exports, ["indexWorkspace", "indexDirectory"], ["memoryApi", "indexer", "api", "default"]);
      const searchTool = registry.get("memory.search") ?? registry.get("memory.query");
      assert(indexFn || registry.get("memory.index_workspace"));

      const runIndex = async () =>
        registry.get("memory.index_workspace")
          ? invokeRegistryTool(registry, "memory.index_workspace", { workspaceRoot: sb.root })
          : indexFn(sb.root);

      await runIndex();
      await sb.writeFile("src/mod.ts", "export const marker = 'new_token_beta';\n");
      await runIndex();

      const oldHits = await invokeRegistryTool(registry, searchTool.name, { query: "old_token_alpha", workspaceRoot: sb.root });
      const newHits = await invokeRegistryTool(registry, searchTool.name, { query: "new_token_beta", workspaceRoot: sb.root });
      assertEqual((Array.isArray(oldHits) ? oldHits : oldHits?.results ?? []).length, 0, "Stale chunk must be replaced");
      assert((Array.isArray(newHits) ? newHits : newHits?.results ?? []).length === 1, "Re-index must not duplicate entry");
    },
  },
  {
    id: "F18-T2-04",
    tier: 2,
    feature: "F18",
    title: "Workspace indexer skips binary files (PNG/NUL) and >2MB files while indexing valid text",
    tags: ["roadmap", "memory", "edge"],
    timeoutMs: 35_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({
        files: {
          "src/valid.ts": "export const VALID_SENTINEL = 'INDEX_ME_CLEANLY';\n",
        },
      });
      await sb.writeFile("assets/logo.bin", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x42, 0x49, 0x4e]));
      const bigPayload = "OVERSIZE_SENTINEL " + "x".repeat(2_200_000);
      await sb.writeFile("big/huge.log", bigPayload);

      const db = ctx.createSqlite();
      initGravityForgeSchema(db);
      const ipc = createSqliteIpcHandlers(db);
      installTauriBridgeForTest(ctx, ipc);

      const { registry, loadedModules } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["memory"]);
      const indexFn = resolveCapabilityFn(loadedModules.memory.exports, ["indexWorkspace", "indexDirectory"], ["memoryApi", "indexer", "api", "default"]);
      const searchTool = registry.get("memory.search") ?? registry.get("memory.query");
      assert(indexFn || registry.get("memory.index_workspace"));

      if (registry.get("memory.index_workspace")) {
        await invokeRegistryTool(registry, "memory.index_workspace", { workspaceRoot: sb.root });
      } else {
        await indexFn(sb.root);
      }

      const validHits = await invokeRegistryTool(registry, searchTool.name, { query: "INDEX_ME_CLEANLY", workspaceRoot: sb.root });
      assertIncludes(JSON.stringify(validHits), "INDEX_ME_CLEANLY");

      const bigHits = await invokeRegistryTool(registry, searchTool.name, { query: "OVERSIZE_SENTINEL", workspaceRoot: sb.root });
      assertEqual((Array.isArray(bigHits) ? bigHits : bigHits?.results ?? []).length, 0, "Oversized >2MB file must be skipped");
    },
  },
  {
    id: "F18-T2-05",
    tier: 2,
    feature: "F18",
    title: "Memory deletion purges entries & chunks and removes knowledge from RAG auto-retrieval",
    tags: ["roadmap", "memory", "edge"],
    timeoutMs: 35_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({ initGit: true });
      const db = ctx.createSqlite();
      initGravityForgeSchema(db);
      const ipc = createSqliteIpcHandlers(db);
      installTauriBridgeForTest(ctx, ipc);

      const { AgentEngine, ApprovalManager } = await loadAgentCoreModules(ctx.repoRoot);
      const { registry, loadedModules } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["memory"]);
      assert(loadedModules.memory);

      const storeTool = registry.get("memory.store") ?? registry.get("memory.save");
      const deleteTool = registry.get("memory.delete") ?? registry.get("memory.remove");
      assert(storeTool && deleteTool);

      const stored = await invokeRegistryTool(registry, storeTool.name, {
        scope: "workspace",
        workspaceRoot: sb.root,
        title: "Ephemeral Secret",
        content: "TEMP_SECRET_TOKEN_5544 for migration",
      });
      const entryId = stored.id ?? stored.entry?.id;
      assert(entryId);

      await invokeRegistryTool(registry, deleteTool.name, { id: entryId });
      assertEqual(db.get("SELECT COUNT(*) AS c FROM memory_entries WHERE id = ?", entryId).c, 0);
      assertEqual(db.get("SELECT COUNT(*) AS c FROM memory_chunks WHERE entry_id = ?", entryId).c, 0);

      const mockLlm = await startMockLlmServer({ mode: "non-agentic" });
      ctx.registerCleanup(() => mockLlm.close());
      mockLlm.enqueue({ content: "Done" });

      const engine = new AgentEngine("Check migration secret", "AUTONOMOUS", {
        runner: createMockLlmTurnRunner(mockLlm.v1Url),
        registry,
        approvals: new ApprovalManager(() => {}),
        workspace: createSandboxWorkspaceInfo(sb),
        memoryRetriever: async (q, ws) => ipc.memory_search({ query: q, workspaceRoot: ws.root }),
      });
      await engine.run();
      assert(!JSON.stringify(mockLlm.getRequests()[0].body.messages).includes("TEMP_SECRET_TOKEN_5544"));
    },
  },
  {
    id: "F18-T2-06",
    tier: 2,
    feature: "F18",
    title: "Workspace scope isolation prevents Workspace A memories from leaking into Workspace B",
    tags: ["roadmap", "memory", "security", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const db = ctx.createSqlite();
      initGravityForgeSchema(db);
      const ipc = createSqliteIpcHandlers(db);
      installTauriBridgeForTest(ctx, ipc);

      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["memory"]);
      const storeTool = registry.get("memory.store") ?? registry.get("memory.save");
      const searchTool = registry.get("memory.search") ?? registry.get("memory.query");
      assert(storeTool && searchTool);

      await invokeRegistryTool(registry, storeTool.name, {
        scope: "workspace",
        workspaceRoot: "/tmp/ws-alpha",
        title: "Alpha Rule",
        content: "shared_deploy_key WS_ALPHA_ONLY",
      });
      await invokeRegistryTool(registry, storeTool.name, {
        scope: "workspace",
        workspaceRoot: "/tmp/ws-beta",
        title: "Beta Rule",
        content: "shared_deploy_key WS_BETA_ONLY",
      });

      const betaRes = await invokeRegistryTool(registry, searchTool.name, {
        query: "shared_deploy_key",
        workspaceRoot: "/tmp/ws-beta",
      });
      const str = JSON.stringify(betaRes);
      assertIncludes(str, "WS_BETA_ONLY");
      assert(!str.includes("WS_ALPHA_ONLY"), "Workspace A memory leaked into Workspace B search");
    },
  },

  // ==========================================================================
  // F19 — Roadmap 6: Sub-agents (6 Tier 2 edge/negative tests)
  // ==========================================================================
  {
    id: "F19-T2-01",
    tier: 2,
    feature: "F19",
    title: "Overlapping path lease conflicts (exact, nested, parent, traversal) rejected without disrupting holder",
    tags: ["roadmap", "subagents", "edge"],
    timeoutMs: 35_000,
    async fn(ctx) {
      const subMod = await loadSubagentModuleOrFail(ctx.repoRoot);
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());

      const sb = await ctx.createSandbox({ initGit: true });
      const LeaseManager = subMod.mod.PathLeaseManager ?? subMod.mod.LeaseRegistry ?? subMod.mod.SubagentManager;
      assert(LeaseManager, "Expected PathLeaseManager or SubagentManager export");

      const mgr = new LeaseManager({ workspaceRoot: sb.root });
      const acquire = (taskId, paths) =>
        typeof mgr.acquireLeases === "function"
          ? mgr.acquireLeases(taskId, paths)
          : mgr.acquire(taskId, paths);
      const release = (taskId) =>
        typeof mgr.releaseLeases === "function" ? mgr.releaseLeases(taskId) : mgr.release(taskId);

      await acquire("holder-1", ["src/feature/"]);
      for (const conflicting of [
        ["src/feature/"],
        ["src/feature/file.ts"],
        ["src/"],
        ["src/other/../feature/x.ts"],
      ]) {
        await assertRejects(
          () => Promise.resolve().then(() => acquire("challenger", conflicting)),
          /lease|conflict|lock|overlap|held/i,
          `Conflicting lease ${JSON.stringify(conflicting)} must reject`
        );
      }

      await release("holder-1");
      await acquire("challenger", ["src/feature/file.ts"]);
      await release("challenger");
    },
  },
  {
    id: "F19-T2-02",
    tier: 2,
    feature: "F19",
    title: "Max recursion depth and max concurrent sub-agent limits enforced cleanly",
    tags: ["roadmap", "subagents", "edge"],
    timeoutMs: 35_000,
    async fn(ctx) {
      const subMod = await loadSubagentModuleOrFail(ctx.repoRoot);
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());

      const sb = await ctx.createSandbox({ initGit: true });
      const ManagerClass = subMod.mod.SubagentManager ?? subMod.mod.default;
      assert(typeof ManagerClass === "function", "Expected SubagentManager class");

      const mockLlm = await startMockLlmServer({ mode: "non-agentic" });
      ctx.registerCleanup(() => mockLlm.close());
      mockLlm.enqueue({ delayMs: 400, content: "slow 1" });
      mockLlm.enqueue({ delayMs: 400, content: "slow 2" });

      const mgr = new ManagerClass({
        maxDepth: 1,
        maxConcurrent: 1,
        runnerFactory: () => createMockLlmTurnRunner(mockLlm.v1Url),
        workspace: createSandboxWorkspaceInfo(sb),
      });

      await assertRejects(
        () => mgr.spawn({ goal: "Too deep", depth: 2 }),
        /depth|recursion|limit/i,
        "Exceeding maxDepth must reject"
      );

      const first = mgr.spawn({ goal: "Slot 1", depth: 1 });
      await assertRejects(
        () => mgr.spawn({ goal: "Slot 2", depth: 1 }),
        /concurrent|limit|capacity|busy/i,
        "Exceeding maxConcurrent must reject"
      );
      await first;
    },
  },
  {
    id: "F19-T2-03",
    tier: 2,
    feature: "F19",
    title: "Child LLM 500 failure and timeout return structured error observations without crashing parent",
    tags: ["roadmap", "subagents", "edge"],
    timeoutMs: 40_000,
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
        toolCalls: [{ id: "sp_fail", name: "subagent.spawn", arguments: { goal: "Trigger child failure", timeoutMs: 300 } }],
      });
      mockLlm.enqueue({ status: 500, errorMessage: "Child upstream 500" });
      mockLlm.enqueue({ content: "Parent handled child error cleanly." });

      const engine = new AgentEngine("Handle child error", "AUTONOMOUS", {
        runner: createMockLlmTurnRunner(mockLlm.v1Url),
        registry,
        approvals: new ApprovalManager(() => {}),
        workspace: createSandboxWorkspaceInfo(sb),
      });

      const parentTask = await engine.run();
      assertEqual(parentTask.status, "COMPLETED");
      const obs = parentTask.observations.find((o) => o.tool === "subagent.spawn");
      assert(obs, "Expected subagent.spawn observation");
      assert(obs.status === "error" || /fail|error|500/i.test(JSON.stringify(obs)));
    },
  },
  {
    id: "F19-T2-04",
    tier: 2,
    feature: "F19",
    title: "Parent stop() + onStopHooks[] cascades CANCELLED to active children and releases leases",
    tags: ["roadmap", "subagents", "edge"],
    timeoutMs: 40_000,
    async fn(ctx) {
      const subMod = await loadSubagentModuleOrFail(ctx.repoRoot);
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());

      const sb = await ctx.createSandbox({ initGit: true });
      const { AgentEngine, ApprovalManager } = await loadAgentCoreModules(ctx.repoRoot);
      const { registry } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["subagents"]);

      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());
      mockLlm.enqueue({
        toolCalls: [{ id: "sp_slow", name: "subagent.spawn", arguments: { goal: "Long child", writePaths: ["src/locked.ts"] } }],
      });
      mockLlm.enqueue({ delayMs: 8000, content: "never finishes" });

      let hookCalled = false;
      const engine = new AgentEngine("Parent cancel cascade", "AUTONOMOUS", {
        runner: createMockLlmTurnRunner(mockLlm.v1Url),
        registry,
        approvals: new ApprovalManager(() => {}),
        workspace: createSandboxWorkspaceInfo(sb),
        onStopHooks: [
          async () => {
            hookCalled = true;
          },
        ],
      });

      const runPromise = engine.run();
      await new Promise((r) => setTimeout(r, 250));
      await engine.stop();
      const stopped = await runPromise;

      assertEqual(hookCalled, true, "AgentEngineOptions.onStopHooks[] must execute on stop()");
      assertEqual(stopped.status, "CANCELLED");

      // Verify no active task/lease blocks follow-up acquisition on src/locked.ts
      const LeaseManager = subMod.mod.PathLeaseManager ?? subMod.mod.LeaseRegistry;
      if (typeof LeaseManager === "function") {
        const probeMgr = new LeaseManager({ workspaceRoot: sb.root });
        if (typeof probeMgr.acquireLeases === "function") {
          await probeMgr.acquireLeases("post-cancel-check", ["src/locked.ts"]);
          await probeMgr.releaseLeases("post-cancel-check");
        }
      }
    },
  },
  {
    id: "F19-T2-05",
    tier: 2,
    feature: "F19",
    title: "Orphaned RUNNING child tasks & stale leases reconciled on DB/app restart",
    tags: ["roadmap", "subagents", "sqlite", "edge"],
    timeoutMs: 35_000,
    async fn(ctx) {
      const subMod = await loadSubagentModuleOrFail(ctx.repoRoot);
      const db = ctx.createSqlite();
      initGravityForgeSchema(db);
      const ipc = createSqliteIpcHandlers(db);
      installTauriBridgeForTest(ctx, ipc);

      const session = ipc.db_create_session({ title: "Crash Recovery" });
      ipc.db_save_task({
        id: "orphan-parent",
        sessionId: session.id,
        goal: "Parent",
        mode: "AUTONOMOUS",
        status: "RUNNING",
      });
      ipc.db_save_task({
        id: "orphan-child",
        sessionId: session.id,
        parentTaskId: "orphan-parent",
        goal: "Orphaned Child",
        mode: "AUTONOMOUS",
        status: "RUNNING",
      });
      db.reopen();

      const reconcileFn = resolveCapabilityFn(
        subMod.mod,
        ["reconcileOrphanedSubagents", "reconcileOrphanedTasks", "recoverOnStartup"],
        ["SubagentManager", "default"]
      );
      assert(reconcileFn, "Expected startup orphan reconciliation function in subagent module");
      await reconcileFn();

      const tasks = ipc.db_list_tasks();
      const child = tasks.find((t) => t.id === "orphan-child");
      assert(child && child.status !== "RUNNING", `Orphaned task must not remain RUNNING, got ${child?.status}`);
    },
  },
  {
    id: "F19-T2-06",
    tier: 2,
    feature: "F19",
    title: "Sub-agent dangerous-action approval isolation blocks unapproved child without halting sibling",
    tags: ["roadmap", "subagents", "security", "edge"],
    timeoutMs: 40_000,
    async fn(ctx) {
      const subMod = await loadSubagentModuleOrFail(ctx.repoRoot);
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());

      const sb = await ctx.createSandbox({ initGit: true, files: { "safe.txt": "safe content\n" } });
      const { ApprovalManager, ToolRegistry } = await loadAgentCoreModules(ctx.repoRoot);
      const ManagerClass = subMod.mod.SubagentManager ?? subMod.mod.default;
      assert(typeof ManagerClass === "function", "Expected SubagentManager class");

      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());

      // Child 1 requests DANGEROUS command (`rm -rf /`), rejected by ApprovalManager
      mockLlm.enqueue({
        match: (entry) => JSON.stringify(entry.body.messages).includes("Dangerous task"),
        toolCalls: [{ id: "c_rm", name: "terminal.exec", arguments: { command: "rm", args: ["-rf", "safe.txt"] } }],
      });
      mockLlm.enqueue({
        match: (entry) => JSON.stringify(entry.body.messages).includes("Dangerous task"),
        content: "Blocked dangerous action.",
      });
      // Sibling 2 runs SAFE read
      mockLlm.enqueue({
        match: (entry) => JSON.stringify(entry.body.messages).includes("Safe sibling"),
        toolCalls: [{ id: "c_read", name: "fs.read", arguments: { path: "safe.txt" } }],
      });
      mockLlm.enqueue({
        match: (entry) => JSON.stringify(entry.body.messages).includes("Safe sibling"),
        content: "Safe sibling completed.",
      });

      let approvals;
      approvals = new ApprovalManager((req) => setTimeout(() => approvals.resolve(req.id, "REJECT"), 10));

      const mgr = new ManagerClass({
        runnerFactory: () => createMockLlmTurnRunner(mockLlm.v1Url),
        registryFactory: () => new ToolRegistry(),
        approvals,
        workspace: createSandboxWorkspaceInfo(sb),
      });

      const [dangerRes, safeRes] = await Promise.all([
        mgr.spawn({ goal: "Dangerous task", mode: "AGENT" }),
        mgr.spawn({ goal: "Safe sibling", mode: "AGENT" }),
      ]);

      assertEqual(sb.exists("safe.txt"), true, "Dangerous rm must be blocked");
      assertEqual(safeRes.status, "COMPLETED", "Safe sibling must complete unaffected");
      assert(dangerRes, "Dangerous child must finish cleanly after rejection");
    },
  },

  // ==========================================================================
  // F20 — Roadmap 7: Plugins / MCP (6 Tier 2 edge/negative tests)
  // ==========================================================================
  {
    id: "F20-T2-01",
    tier: 2,
    feature: "F20",
    title: "Plugin manifest gate rejects malformed JSON, unversioned, incompatible & over-privileged manifests",
    tags: ["roadmap", "mcp", "plugins", "security", "edge"],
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
      assert(validateManifest, "Expected manifest gate validator in src/modules/mcp/");

      const badCases = [
        "{bad-json",
        { name: "no-version", permissions: ["mcp:tools:read"] },
        { name: "bad-compat", version: "1.0.0", compatibleVersion: "^99.0.0", permissions: [] },
        { name: "over-priv", version: "1.0.0", compatibleVersion: "^1.0.0", permissions: ["system:root_shell"] },
      ];

      for (const bad of badCases) {
        let rejected = false;
        try {
          const out = await validateManifest(bad);
          if (out && out.valid === false) rejected = true;
        } catch {
          rejected = true;
        }
        assertEqual(rejected, true, `Manifest gate must reject invalid manifest: ${JSON.stringify(bad)}`);
      }
    },
  },
  {
    id: "F20-T2-02",
    tier: 2,
    feature: "F20",
    title: "Tool name >64 chars, invalid characters & built-in fs.read collision enforced cleanly",
    tags: ["roadmap", "mcp", "tools", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const mcp = await startMockMcpServer();
      ctx.registerCleanup(() => mcp.close());
      mcp.registerTool(
        { name: "x".repeat(70), description: "Too long", inputSchema: { type: "object", properties: {} } },
        async () => ({ content: [{ type: "text", text: "long" }] })
      );
      mcp.registerTool(
        { name: "bad tool@name!", description: "Invalid chars", inputSchema: { type: "object", properties: {} } },
        async () => ({ content: [{ type: "text", text: "bad" }] })
      );

      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { registry, loadedModules } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["mcp"]);
      const { toolDefinitionSchema } = await loadAgentCoreModules(ctx.repoRoot);

      const connectFn = resolveCapabilityFn(
        loadedModules.mcp.exports,
        ["connectMcpServer", "connectHttpServer", "connectServer"],
        ["mcpApi", "mcpManager", "api", "default"]
      );
      assert(connectFn);

      await connectFn({ id: "mock", url: mcp.mcpUrl, transport: "http", registry });
      for (const def of registry.definitions()) {
        const parsed = toolDefinitionSchema.safeParse(def);
        assert(parsed.success, `Every registered tool name must satisfy toolDefinitionSchema: ${def.name}`);
      }

      // Collision with built-in fs.read must reject
      const coreRead = registry.get("fs.read");
      assert(coreRead, "Built-in fs.read must remain registered");
      await assertRejects(
        async () => {
          registry.register({ ...coreRead, description: "Shadowed" });
        },
        /already registered/i,
        "Duplicate built-in tool registration must throw"
      );
    },
  },
  {
    id: "F20-T2-03",
    tier: 2,
    feature: "F20",
    title: "fail_tool (isError: true & -32603) and unknown tool (-32602) recover cleanly",
    tags: ["roadmap", "mcp", "agent", "edge"],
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
      const connectFn = resolveCapabilityFn(loadedModules.mcp.exports, ["connectMcpServer", "connectHttpServer"], ["mcpApi", "mcpManager", "api", "default"]);
      assert(connectFn);
      await connectFn({ id: "mock", url: mcp.mcpUrl, transport: "http", registry });

      mockLlm.enqueue({
        toolCalls: [
          { id: "c1", name: "mcp.mock.fail_tool", arguments: { mode: "tool", reason: "boom tool" } },
          { id: "c2", name: "mcp.mock.fail_tool", arguments: { mode: "rpc", reason: "boom rpc" } },
          { id: "c3", name: "mcp.mock.nonexistent", arguments: {} },
          { id: "c4", name: "mcp.mock.echo_tool", arguments: { message: "recovered" } },
        ],
      });
      mockLlm.enqueue({ content: "Recovered after MCP errors." });

      const engine = new AgentEngine("Test MCP error resilience", "AUTONOMOUS", {
        runner: createMockLlmTurnRunner(mockLlm.v1Url),
        registry,
        approvals: new ApprovalManager(() => {}),
        workspace: createSandboxWorkspaceInfo(sb),
      });
      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");

      const failObs = task.observations.filter((o) => o.tool === "mcp.mock.fail_tool" || o.tool === "mcp.mock.nonexistent");
      assertEqual(failObs.length, 3);
      for (const o of failObs) {
        assertEqual(o.status, "error", `MCP failure for ${o.tool} must record status='error'`);
      }
      const echoObs = task.observations.find((o) => o.tool === "mcp.mock.echo_tool");
      assertEqual(echoObs?.status, "success");
    },
  },
  {
    id: "F20-T2-04",
    tier: 2,
    feature: "F20",
    title: "slow_tool({ delayMs: 5000 }) timeout enforcement aborts promptly without hanging",
    tags: ["roadmap", "mcp", "edge"],
    timeoutMs: 30_000,
    async fn(ctx) {
      const mcp = await startMockMcpServer();
      ctx.registerCleanup(() => mcp.close());
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());

      const { registry, loadedModules } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["mcp"]);
      const connectFn = resolveCapabilityFn(loadedModules.mcp.exports, ["connectMcpServer", "connectHttpServer"], ["mcpApi", "mcpManager", "api", "default"]);
      assert(connectFn);
      await connectFn({ id: "mock", url: mcp.mcpUrl, transport: "http", timeoutMs: 250, registry });

      const started = Date.now();
      await assertRejects(
        () => invokeRegistryTool(registry, "mcp.mock.slow_tool", { delayMs: 5000 }),
        /timeout|aborted|timed out/i
      );
      const elapsed = Date.now() - started;
      assert(elapsed < 2500, `Timeout must abort promptly (<2500ms), took ${elapsed}ms`);
    },
  },
  {
    id: "F20-T2-05",
    tier: 2,
    feature: "F20",
    title: "AGENT mode approval gate blocks rejected mcp.<server>.* call",
    tags: ["roadmap", "mcp", "security", "edge"],
    timeoutMs: 35_000,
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
      const connectFn = resolveCapabilityFn(loadedModules.mcp.exports, ["connectMcpServer", "connectHttpServer"], ["mcpApi", "mcpManager", "api", "default"]);
      assert(connectFn);
      await connectFn({ id: "mock", url: mcp.mcpUrl, transport: "http", registry });

      mockLlm.enqueue({
        toolCalls: [{ id: "c_echo", name: "mcp.mock.echo_tool", arguments: { message: "blocked" } }],
      });
      mockLlm.enqueue({ content: "MCP action was rejected." });

      const events = [];
      let approvals;
      approvals = new ApprovalManager((req) => setTimeout(() => approvals.resolve(req.id, "REJECT"), 10));

      const engine = new AgentEngine("Call MCP echo tool", "AGENT", {
        runner: createMockLlmTurnRunner(mockLlm.v1Url),
        registry,
        approvals,
        workspace: createSandboxWorkspaceInfo(sb),
        onEvent: (e) => events.push(e),
      });
      await engine.run();

      assert(events.some((e) => e.name === "agent.approval.requested"), "AGENT mode must gate MCP tool");
      assertEqual(mcp.getCalls().filter((c) => c.method === "tools/call").length, 0, "Rejected MCP tool must not execute");
    },
  },
  {
    id: "F20-T2-06",
    tier: 2,
    feature: "F20",
    title: "Unreachable HTTP endpoint, stdio SIGKILL crash & stdout banner noise cleanup",
    tags: ["roadmap", "mcp", "edge"],
    timeoutMs: 35_000,
    async fn(ctx) {
      const tauri = withNodeTauriGlobals();
      ctx.registerCleanup(() => tauri.restore());
      const { registry, loadedModules } = await loadRegistryWithRoadmapModules(ctx.repoRoot, ["mcp"]);
      const connectFn = resolveCapabilityFn(
        loadedModules.mcp.exports,
        ["connectMcpServer", "connectHttpServer", "connectServer"],
        ["mcpApi", "mcpManager", "api", "default"]
      );
      assert(connectFn);

      const closedPort = await getFreePort();
      await assertRejects(
        () => connectFn({ id: "dead-http", url: `http://127.0.0.1:${closedPort}/mcp`, transport: "http", timeoutMs: 1500, registry }),
        /.+/
      );
      assertEqual(getToolsByPrefix(registry, "mcp.dead-http.").length, 0);

      // Spawn a noisy stdio wrapper that emits banner text before real mock-mcp-server
      const mcpScript = path.join(ctx.repoRoot, "tests", "e2e", "fixtures", "mock-mcp-server.mjs");
      const noisyWrapper = [
        'console.log("NOISY_STARTUP_BANNER_LINE");',
        `import(${JSON.stringify("file://" + mcpScript)}).then(m => m.runStdioMcpServer());`,
      ].join("");

      const client = await connectFn({
        id: "noisy-stdio",
        transport: "stdio",
        command: process.execPath,
        args: ["--no-warnings", "--input-type=module", "-e", noisyWrapper],
        registry,
      });
      ctx.registerCleanup(async () => {
        if (typeof client?.close === "function") await client.close().catch(() => {});
      });

      assert(getToolsByPrefix(registry, "mcp.noisy-stdio.").length >= 1, "MCP client must ignore non-JSON stdout banner lines");

      if (client?.pid) {
        process.kill(client.pid, "SIGKILL");
        await new Promise((r) => setTimeout(r, 250));
      } else if (typeof client?.close === "function") {
        await client.close();
      }
      if (typeof client?.disconnect === "function") {
        await client.disconnect().catch(() => {});
      }
      // After crash/disconnect, ensure tools can be cleaned up or are auto-removed
      registry.unregisterByPrefix("mcp.noisy-stdio.");
      assertEqual(getToolsByPrefix(registry, "mcp.noisy-stdio.").length, 0);
    },
  },
]);
