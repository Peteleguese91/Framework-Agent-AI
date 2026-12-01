import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { runCargoCheck, runCargoTest, runProcess, killProcessTree } from "../../fixtures/workspace-sandbox.mjs";

export async function assertCargoCheckPasses({ repoRoot, timeoutMs = 180_000 } = {}) {
  const res = await runCargoCheck({ repoRoot, args: ["--message-format=short"], timeoutMs });
  if (res.code !== 0) {
    throw new Error(`cargo check failed (code ${res.code}):\n${res.stderr || res.stdout}`);
  }
  return res;
}

export async function assertCargoTestsPass({
  repoRoot,
  filter,
  minPassed = 1,
  libOnly = true,
  timeoutMs = 180_000,
} = {}) {
  const args = [];
  if (libOnly) args.push("--lib");
  if (filter) args.push(filter);
  const res = await runCargoTest({ repoRoot, args, timeoutMs });
  const combined = `${res.stdout}\n${res.stderr}`;

  if (res.code !== 0) {
    throw new Error(
      `cargo test ${args.join(" ")} failed (code ${res.code}):\n${combined.slice(-2500)}`
    );
  }

  const summaryRe = /test result:\s+\w+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;/g;
  let totalPassed = 0;
  let totalFailed = 0;
  let matchedSummaries = 0;
  for (const match of combined.matchAll(summaryRe)) {
    matchedSummaries += 1;
    totalPassed += Number(match[1]);
    totalFailed += Number(match[2]);
  }

  if (matchedSummaries === 0 || totalFailed > 0 || totalPassed < minPassed) {
    throw new Error(
      `cargo test ${args.join(" ")} did not meet passing threshold (summaries=${matchedSummaries}, passed=${totalPassed}, failed=${totalFailed}, required>=${minPassed}). Output:\n${combined.slice(-2000)}`
    );
  }

  return { ...res, totalPassed, totalFailed, matchedSummaries };
}

export async function resolveSidecarEntrypoint(repoRoot, relDir = "sidecars/browser-worker") {
  const sidecarDir = path.join(repoRoot, relDir);
  if (!fs.existsSync(sidecarDir) || !fs.statSync(sidecarDir).isDirectory()) {
    throw new Error(`Sidecar directory does not exist: ${relDir}`);
  }

  const pkgPath = path.join(sidecarDir, "package.json");
  let pkg = null;
  if (fs.existsSync(pkgPath)) {
    pkg = JSON.parse(await fsp.readFile(pkgPath, "utf8"));
  }

  const candidateRel = [];
  if (pkg) {
    if (typeof pkg.bin === "string") candidateRel.push(pkg.bin);
    else if (pkg.bin && typeof pkg.bin === "object") {
      candidateRel.push(...Object.values(pkg.bin).filter((v) => typeof v === "string"));
    }
    if (typeof pkg.main === "string") candidateRel.push(pkg.main);
    if (typeof pkg.module === "string") candidateRel.push(pkg.module);
  }
  candidateRel.push(
    "dist/index.mjs",
    "dist/index.js",
    "src/index.mjs",
    "src/index.js",
    "index.mjs",
    "index.js",
    "src/index.ts",
    "index.ts"
  );

  for (const rel of candidateRel) {
    const abs = path.resolve(sidecarDir, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const isTs = abs.endsWith(".ts") || abs.endsWith(".mts");
      return {
        sidecarDir,
        entryPath: abs,
        pkg,
        command: process.execPath,
        args: isTs ? ["--experimental-strip-types", abs] : [abs],
      };
    }
  }

  throw new Error(`No runnable entrypoint found under ${relDir}`);
}

export function createJsonRpcStdioClient({ command, args = [], cwd, env = {} }) {
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });

  let nextId = 1;
  let stdoutBuf = Buffer.alloc(0);
  const stderrChunks = [];
  const noiseLines = [];
  const notifications = [];
  const pending = new Map();
  let exited = false;
  let exitCode = null;
  let exitSignal = null;

  function rejectAllPending(reason) {
    for (const [, item] of pending) {
      clearTimeout(item.timer);
      item.reject(new Error(reason));
    }
    pending.clear();
  }

  function handleParsedMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== null && msg.id !== undefined) {
      const item = pending.get(msg.id);
      if (item) {
        clearTimeout(item.timer);
        pending.delete(msg.id);
        item.resolve(msg);
        return;
      }
    }
    notifications.push(msg);
  }

  function processBuffer() {
    while (stdoutBuf.length > 0) {
      const asAscii = stdoutBuf.toString("utf8", 0, Math.min(stdoutBuf.length, 64));
      if (asAscii.startsWith("Content-Length:")) {
        const headerEnd = stdoutBuf.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerStr = stdoutBuf.subarray(0, headerEnd).toString("utf8");
        const m = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          stdoutBuf = stdoutBuf.subarray(headerEnd + 4);
          continue;
        }
        const len = Number(m[1]);
        const bodyStart = headerEnd + 4;
        if (stdoutBuf.length < bodyStart + len) return;
        const bodyStr = stdoutBuf.subarray(bodyStart, bodyStart + len).toString("utf8");
        stdoutBuf = stdoutBuf.subarray(bodyStart + len);
        try {
          handleParsedMessage(JSON.parse(bodyStr));
        } catch {
          noiseLines.push(bodyStr);
        }
        continue;
      }

      const nlIdx = stdoutBuf.indexOf("\n");
      if (nlIdx === -1) return;
      const line = stdoutBuf.subarray(0, nlIdx).toString("utf8").replace(/\r$/, "");
      stdoutBuf = stdoutBuf.subarray(nlIdx + 1);
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        handleParsedMessage(JSON.parse(trimmed));
      } catch {
        noiseLines.push(trimmed);
      }
    }
  }

  child.stdout.on("data", (chunk) => {
    stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
    processBuffer();
  });

  child.stderr.on("data", (chunk) => {
    stderrChunks.push(chunk.toString("utf8"));
  });

  child.once("exit", (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
    rejectAllPending(`JSON-RPC stdio child exited (code=${code}, signal=${signal})`);
  });

  child.once("error", (err) => {
    exited = true;
    rejectAllPending(`JSON-RPC stdio child error: ${err.message}`);
  });

  function sendRaw(rawText) {
    if (exited || !child.stdin.writable) {
      throw new Error("Cannot write to closed stdio child stdin");
    }
    child.stdin.write(rawText);
  }

  function request(method, params = {}, timeoutMs = 15_000) {
    const id = nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`JSON-RPC request '${method}' (id=${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        sendRaw(payload);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  function notify(method, params = {}) {
    sendRaw(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async function closeStdinAndWait(timeoutMs = 5000) {
    if (exited) return { code: exitCode, signal: exitSignal };
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    const done = await new Promise((resolve) => {
      if (exited) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => resolve(false), timeoutMs);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    if (!done) {
      await killProcessTree(child, 1000);
      throw new Error(`Stdio child (pid=${child.pid}) did not exit within ${timeoutMs}ms after stdin EOF`);
    }
    return { code: exitCode, signal: exitSignal };
  }

  async function forceKill(sig = "SIGKILL") {
    try {
      if (child.pid) process.kill(-child.pid, sig);
    } catch {
      try {
        if (child.pid) process.kill(child.pid, sig);
      } catch {
        // already dead
      }
    }
    await killProcessTree(child, 1000);
  }

  return {
    pid: child.pid,
    child,
    request,
    notify,
    sendRaw,
    closeStdinAndWait,
    forceKill,
    isAlive: () => !exited && child.exitCode === null && child.signalCode === null,
    getExit: () => ({ exited, code: exitCode, signal: exitSignal }),
    getNoiseLines: () => noiseLines.slice(),
    getNotifications: () => notifications.slice(),
    getStderr: () => stderrChunks.join(""),
  };
}

export async function findMatchingProcesses(pattern) {
  const res = await runProcess("ps", ["-eo", "pid=,ppid=,args="], { timeoutMs: 5000 });
  if (res.code !== 0) return [];
  const regex = pattern instanceof RegExp ? pattern : new RegExp(String(pattern));
  const out = [];
  for (const line of res.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const cmdline = match[3];
    if (pid === process.pid || cmdline.startsWith("ps -eo")) continue;
    if (regex.test(cmdline)) {
      out.push({ pid, ppid, cmdline });
    }
  }
  return out;
}

export async function assertNoOrphanProcesses(pattern, graceMs = 1500) {
  const deadline = Date.now() + graceMs;
  let surviving = [];
  while (true) {
    surviving = await findMatchingProcesses(pattern);
    if (surviving.length === 0 || Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (surviving.length > 0) {
    throw new Error(
      `Detected ${surviving.length} orphan process(es) matching ${String(pattern)}: ${JSON.stringify(surviving)}`
    );
  }
}
