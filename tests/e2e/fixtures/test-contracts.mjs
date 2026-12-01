import nodeAssert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";

const execFileAsync = promisify(execFile);

export const TIERS = Object.freeze([1, 2, 3, 4]);

export const FEATURES = Object.freeze([
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11",
  "F12", "F13", "F14", "F15", "F16", "F17", "F18", "F19", "F20", "F21", "F22",
]);

export const FEATURE_NAMES = Object.freeze({
  F1: "ApprovalManager AGENT+MODERATE",
  F2: "Extended Command Risk",
  F3: "computer.open_app Risk Policy",
  F4: "Turn-Aware Multi-Compaction",
  F5: "Dynamic Planning & Step Tracking",
  F6: "SQLite Persistence (rusqlite)",
  F7: "Multi-Instance AgentEngine Registry",
  F8: "Multimodal ChatMessage & Screenshot",
  F9: "Cross-Platform Computer Control",
  F10: "Multi-Model Local & Cloud Support",
  F11: "Agentic vs Non-Agentic Detection",
  F12: "Fast Cross-Platform Voice Pipeline",
  F13: "Live Voice Audio Telemetry",
  F14: "Roadmap 1: Git UI & Tools",
  F15: "Roadmap 2: Diff/Changes Review UI",
  F16: "Roadmap 3: Browser Sidecar (Playwright)",
  F17: "Roadmap 4: Vision / OCR",
  F18: "Roadmap 5: Persistent Memory / RAG",
  F19: "Roadmap 6: Sub-agents",
  F20: "Roadmap 7: Plugins / MCP",
  F21: "Redesigned Daily-Use UI",
  F22: "Neural Network Visualizer (Startup)",
});

export const TIER_THRESHOLDS = Object.freeze({
  1: Object.freeze({ perFeature: 5, total: 110 }),
  2: Object.freeze({ perFeature: 5, total: 110 }),
  3: Object.freeze({ total: 22 }),
  4: Object.freeze({ total: 11 }),
  totalMinimum: 253,
});

const TIER_SET = new Set(TIERS);
const FEATURE_SET = new Set(FEATURES);

/**
 * Validate and normalize a single test descriptor.
 */
export function defineTest(descriptor) {
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) {
    throw new TypeError("Test descriptor must be a non-null plain object");
  }

  const {
    id,
    tier,
    feature,
    features,
    title,
    tags = [],
    timeoutMs,
    skip = false,
    fn,
  } = descriptor;

  if (typeof id !== "string" || id.trim().length === 0) {
    throw new TypeError("Test descriptor 'id' must be a non-empty string");
  }
  const normalizedId = id.trim();

  if (!Number.isInteger(tier) || !TIER_SET.has(tier)) {
    throw new TypeError(
      `Test '${normalizedId}' has invalid 'tier': ${String(tier)} (expected 1, 2, 3, or 4)`
    );
  }

  if (typeof feature !== "string" || !FEATURE_SET.has(feature)) {
    throw new TypeError(
      `Test '${normalizedId}' has invalid 'feature': ${String(feature)} (expected F1..F22)`
    );
  }

  const featureList = [feature];
  if (features !== undefined) {
    if (!Array.isArray(features)) {
      throw new TypeError(`Test '${normalizedId}' field 'features' must be an array`);
    }
    for (const item of features) {
      if (typeof item !== "string" || !FEATURE_SET.has(item)) {
        throw new TypeError(
          `Test '${normalizedId}' has invalid entry in 'features': ${String(item)}`
        );
      }
      if (!featureList.includes(item)) {
        featureList.push(item);
      }
    }
  }

  if (typeof title !== "string" || title.trim().length === 0) {
    throw new TypeError(`Test '${normalizedId}' requires a non-empty 'title'`);
  }

  if (!Array.isArray(tags) || tags.some((t) => typeof t !== "string" || t.trim().length === 0)) {
    throw new TypeError(`Test '${normalizedId}' field 'tags' must be an array of non-empty strings`);
  }

  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
    throw new TypeError(`Test '${normalizedId}' field 'timeoutMs' must be a positive integer`);
  }

  if (typeof skip !== "boolean" && typeof skip !== "string") {
    throw new TypeError(`Test '${normalizedId}' field 'skip' must be boolean or string`);
  }

  if (typeof fn !== "function") {
    throw new TypeError(`Test '${normalizedId}' requires a function 'fn'`);
  }

  return Object.freeze({
    id: normalizedId,
    tier,
    feature,
    features: Object.freeze(featureList),
    title: title.trim(),
    tags: Object.freeze(tags.map((t) => t.trim())),
    timeoutMs,
    skip,
    fn,
  });
}

/**
 * Define and validate a suite array, ensuring intra-module ID uniqueness.
 */
export function defineSuite(descriptors) {
  if (!Array.isArray(descriptors)) {
    throw new TypeError("defineSuite expects an array of test descriptors");
  }
  const seen = new Set();
  const normalized = [];
  for (const raw of descriptors) {
    const test = defineTest(raw);
    if (seen.has(test.id)) {
      throw new Error(`Duplicate test id inside suite: '${test.id}'`);
    }
    seen.add(test.id);
    normalized.push(test);
  }
  return Object.freeze(normalized);
}

/**
 * Validate a complete registry of test descriptors across suites.
 * Optionally checks full TEST_INFRA.md threshold coverage.
 */
export function validateTestRegistry(tests, options = {}) {
  const { strictThresholds = false, throwOnError = false } = options;

  const errors = [];
  const thresholdFailures = [];
  const seenIds = new Set();
  const normalized = [];

  const byTier = { 1: 0, 2: 0, 3: 0, 4: 0 };
  const byFeature = Object.fromEntries(FEATURES.map((f) => [f, 0]));
  const byTierAndFeature = {
    1: Object.fromEntries(FEATURES.map((f) => [f, 0])),
    2: Object.fromEntries(FEATURES.map((f) => [f, 0])),
    3: Object.fromEntries(FEATURES.map((f) => [f, 0])),
    4: Object.fromEntries(FEATURES.map((f) => [f, 0])),
  };

  if (!Array.isArray(tests)) {
    errors.push("Test registry must be an array");
  } else {
    for (let i = 0; i < tests.length; i += 1) {
      try {
        const entry = defineTest(tests[i]);
        if (seenIds.has(entry.id)) {
          errors.push(`Duplicate test id '${entry.id}'`);
          continue;
        }
        seenIds.add(entry.id);
        normalized.push(entry);
        byTier[entry.tier] += 1;
        for (const feat of entry.features) {
          byFeature[feat] += 1;
          byTierAndFeature[entry.tier][feat] += 1;
        }
      } catch (err) {
        errors.push(
          `Invalid test descriptor at index ${i}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  for (const tier of [1, 2]) {
    const req = TIER_THRESHOLDS[tier];
    if (byTier[tier] < req.total) {
      thresholdFailures.push(
        `Tier ${tier} count ${byTier[tier]} is below threshold ${req.total}`
      );
    }
    for (const feat of FEATURES) {
      const count = byTierAndFeature[tier][feat];
      if (count < req.perFeature) {
        thresholdFailures.push(
          `Tier ${tier} feature ${feat} count ${count} is below per-feature threshold ${req.perFeature}`
        );
      }
    }
  }

  if (byTier[3] < TIER_THRESHOLDS[3].total) {
    thresholdFailures.push(
      `Tier 3 count ${byTier[3]} is below threshold ${TIER_THRESHOLDS[3].total}`
    );
  }
  if (byTier[4] < TIER_THRESHOLDS[4].total) {
    thresholdFailures.push(
      `Tier 4 count ${byTier[4]} is below threshold ${TIER_THRESHOLDS[4].total}`
    );
  }
  if (normalized.length < TIER_THRESHOLDS.totalMinimum) {
    thresholdFailures.push(
      `Total test count ${normalized.length} is below threshold ${TIER_THRESHOLDS.totalMinimum}`
    );
  }

  const structuralValid = errors.length === 0;
  const thresholdsMet = thresholdFailures.length === 0;
  const valid = structuralValid && (!strictThresholds || thresholdsMet);

  const report = {
    valid,
    structuralValid,
    thresholdsMet,
    errors,
    thresholdFailures,
    tests: normalized,
    counts: {
      total: normalized.length,
      byTier,
      byFeature,
      byTierAndFeature,
    },
    thresholds: TIER_THRESHOLDS,
  };

  if (throwOnError && !valid) {
    const details = [
      ...errors,
      ...(strictThresholds ? thresholdFailures : []),
    ].join("; ");
    throw new Error(`Test registry validation failed: ${details}`);
  }

  return report;
}

// ============================================================================
// Assertion Utilities
// ============================================================================

export function assert(condition, message = "Assertion failed") {
  nodeAssert.ok(condition, message);
}

export function assertEqual(actual, expected, message) {
  nodeAssert.strictEqual(actual, expected, message);
}

export function assertDeepEqual(actual, expected, message) {
  nodeAssert.deepStrictEqual(actual, expected, message);
}

export function assertIncludes(haystack, needle, message) {
  if (typeof haystack === "string") {
    if (!haystack.includes(String(needle))) {
      throw new nodeAssert.AssertionError({
        message: message ?? `Expected string to include ${JSON.stringify(needle)}`,
        actual: haystack,
        expected: needle,
        operator: "includes",
      });
    }
    return;
  }
  if (Array.isArray(haystack)) {
    if (!haystack.includes(needle)) {
      throw new nodeAssert.AssertionError({
        message: message ?? `Expected array to include ${JSON.stringify(needle)}`,
        actual: haystack,
        expected: needle,
        operator: "includes",
      });
    }
    return;
  }
  if (haystack instanceof Set) {
    if (!haystack.has(needle)) {
      throw new nodeAssert.AssertionError({
        message: message ?? `Expected Set to contain ${JSON.stringify(needle)}`,
        actual: [...haystack],
        expected: needle,
        operator: "includes",
      });
    }
    return;
  }
  throw new TypeError("assertIncludes expects a string, Array, or Set as haystack");
}

export function assertMatches(text, pattern, message) {
  const regex = pattern instanceof RegExp ? pattern : new RegExp(String(pattern));
  if (typeof text !== "string" || !regex.test(text)) {
    throw new nodeAssert.AssertionError({
      message: message ?? `Expected value to match ${regex}`,
      actual: text,
      expected: regex.toString(),
      operator: "matches",
    });
  }
}

export async function assertRejects(fnOrPromise, matcher, message) {
  let rejected = false;
  let caught;
  try {
    const promise = typeof fnOrPromise === "function" ? fnOrPromise() : fnOrPromise;
    await promise;
  } catch (err) {
    rejected = true;
    caught = err;
  }

  if (!rejected) {
    throw new nodeAssert.AssertionError({
      message: message ?? "Expected promise/function to reject, but it resolved",
      operator: "rejects",
    });
  }

  if (matcher !== undefined) {
    const errMsg = caught instanceof Error ? caught.message : String(caught);
    if (matcher instanceof RegExp) {
      if (!matcher.test(errMsg)) {
        throw new nodeAssert.AssertionError({
          message:
            message ?? `Expected rejection message ${JSON.stringify(errMsg)} to match ${matcher}`,
          actual: errMsg,
          expected: matcher.toString(),
          operator: "rejects",
        });
      }
    } else if (typeof matcher === "string") {
      if (!errMsg.includes(matcher)) {
        throw new nodeAssert.AssertionError({
          message:
            message ?? `Expected rejection message ${JSON.stringify(errMsg)} to include ${JSON.stringify(matcher)}`,
          actual: errMsg,
          expected: matcher,
          operator: "rejects",
        });
      }
    } else if (typeof matcher === "function") {
      if (matcher.prototype instanceof Error || matcher === Error) {
        if (!(caught instanceof matcher)) {
          throw new nodeAssert.AssertionError({
            message: message ?? `Expected error to be instance of ${matcher.name}`,
            actual: caught,
            expected: matcher.name,
            operator: "rejects",
          });
        }
      } else {
        const matched = await matcher(caught);
        if (!matched) {
          throw new nodeAssert.AssertionError({
            message: message ?? `Rejection predicate returned falsy for error: ${errMsg}`,
            actual: caught,
            operator: "rejects",
          });
        }
      }
    }
  }

  return caught;
}

export async function assertEventually(fn, options = {}) {
  const {
    timeoutMs = 5000,
    intervalMs = 50,
    message = "Condition did not become true before timeout",
  } = options;

  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  let lastValue;

  while (true) {
    try {
      const value = await fn();
      lastValue = value;
      if (value) {
        return value;
      }
      lastError = null;
    } catch (err) {
      lastError = err;
    }

    if (Date.now() >= deadline) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  const detail = lastError
    ? `last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`
    : `last value: ${JSON.stringify(lastValue)}`;
  throw new nodeAssert.AssertionError({
    message: `${message} (timed out after ${timeoutMs}ms; ${detail})`,
    actual: lastValue,
    operator: "eventually",
  });
}

// ============================================================================
// Opaque-Box Runtime Probing Helpers
// ============================================================================

export function findRepoRoot(startDir = import.meta.dirname) {
  let current = path.resolve(startDir);
  while (true) {
    const hasCargo = fs.existsSync(path.join(current, "src-tauri", "Cargo.toml"));
    const hasPkg = fs.existsSync(path.join(current, "package.json"));
    const hasInfra = fs.existsSync(path.join(current, "TEST_INFRA.md"));
    if ((hasCargo && hasPkg) || hasInfra) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(`Unable to locate GravityForge repository root from ${startDir}`);
    }
    current = parent;
  }
}

export async function probeHttp(url, options = {}) {
  const { method = "GET", headers = {}, body, timeoutMs = 3000 } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const init = {
      method,
      headers: { ...headers },
      signal: controller.signal,
    };
    if (body !== undefined) {
      if (typeof body === "string" || body instanceof Uint8Array) {
        init.body = body;
      } else {
        init.body = JSON.stringify(body);
        if (!init.headers["content-type"] && !init.headers["Content-Type"]) {
          init.headers["content-type"] = "application/json";
        }
      }
    }
    const res = await fetch(url, init);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return {
      ok: res.ok,
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
      text,
      json,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      headers: {},
      text: "",
      json: null,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeCargo(repoRoot = findRepoRoot()) {
  const manifestPath = path.join(repoRoot, "src-tauri", "Cargo.toml");
  const result = {
    available: false,
    manifestPath,
    manifestExists: fs.existsSync(manifestPath),
    cargoVersion: null,
    rustcVersion: null,
    targets: [],
    error: null,
  };

  try {
    const [cargoRes, rustcRes] = await Promise.all([
      execFileAsync("cargo", ["--version"], { timeout: 5000 }),
      execFileAsync("rustc", ["--version"], { timeout: 5000 }),
    ]);
    result.cargoVersion = cargoRes.stdout.trim();
    result.rustcVersion = rustcRes.stdout.trim();

    if (result.manifestExists) {
      const metaRes = await execFileAsync(
        "cargo",
        ["metadata", "--no-deps", "--offline", "--manifest-path", manifestPath, "--format-version", "1"],
        { timeout: 10000 }
      );
      const metadata = JSON.parse(metaRes.stdout);
      const pkg = (metadata.packages || []).find((p) => p.manifest_path === manifestPath) ?? metadata.packages?.[0];
      result.targets = (pkg?.targets || []).map((t) => ({ name: t.name, kind: t.kind }));
    }
    result.available = true;
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }
  return result;
}

export async function probeSqlite() {
  const result = {
    nodeSqlite: false,
    fts5: false,
    cliAvailable: false,
    cliVersion: null,
    error: null,
  };

  try {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE _probe_fts USING fts5(body);");
      db.exec("INSERT INTO _probe_fts(body) VALUES ('gravityforge');");
      const row = db.prepare("SELECT body FROM _probe_fts WHERE _probe_fts MATCH 'gravityforge'").get();
      result.nodeSqlite = true;
      result.fts5 = row?.body === "gravityforge";
    } finally {
      db.close();
    }
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }

  try {
    const { stdout } = await execFileAsync("sqlite3", ["--version"], { timeout: 5000 });
    result.cliAvailable = true;
    result.cliVersion = stdout.trim();
  } catch {
    result.cliAvailable = false;
  }

  return result;
}

export async function probeBrowser() {
  const candidates = [
    process.env.CHROME_BIN,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);

  let chromePath = null;
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      chromePath = candidate;
      break;
    }
  }

  let chromeVersion = null;
  if (chromePath) {
    try {
      const { stdout } = await execFileAsync(chromePath, ["--version"], { timeout: 5000 });
      chromeVersion = stdout.trim();
    } catch {
      chromeVersion = null;
    }
  }

  let pythonPlaywright = false;
  try {
    const { stdout } = await execFileAsync(
      "python3",
      ["-c", "import playwright; print('ok')"],
      { timeout: 5000 }
    );
    pythonPlaywright = stdout.trim() === "ok";
  } catch {
    pythonPlaywright = false;
  }

  return {
    available: Boolean(chromePath),
    chromePath,
    chromeVersion,
    cdpSupported: typeof globalThis.WebSocket === "function" && Boolean(chromePath),
    pythonPlaywright,
  };
}
