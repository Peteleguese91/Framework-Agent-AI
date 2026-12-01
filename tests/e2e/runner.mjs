import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  TIERS,
  FEATURES,
  FEATURE_NAMES,
  TIER_THRESHOLDS,
  validateTestRegistry,
  findRepoRoot,
} from "./fixtures/test-contracts.mjs";
import { runFixturesSelfCheck } from "./fixtures/fixtures.selfcheck.mjs";
import {
  createWorkspaceSandbox,
  createSqliteSandbox,
  cleanupAllSandboxes,
} from "./fixtures/workspace-sandbox.mjs";

const E2E_ROOT = import.meta.dirname;
const SUITES_ROOT = path.join(E2E_ROOT, "suites");

function printHelp() {
  const text = `GravityForge Opaque-Box E2E Test Runner

Usage:
  node --no-warnings tests/e2e/runner.mjs [options]

Options:
  --tier <1|2|3|4>        Run/list specific tier(s) (repeatable or comma-separated)
  --all                   Run all tiers 1-4 (default when no --tier is specified)
  --feature <F1[,F2...]>  Filter by feature ID(s) F1..F22 (repeatable or comma-separated)
  --tag <tag>             Filter by tag(s) (repeatable or comma-separated)
  --list                  List discovered tests grouped by tier and feature
  --verify-suite          Validate suite structure, duplicate IDs, fixture self-checks, and threshold coverage
  --check-infra           Alias/companion to --verify-suite reporting threshold progress without failing pre-M6
  --strict-thresholds     With --verify-suite, fail (exit 1) unless all TEST_INFRA.md count thresholds are met
  --json                  Emit a single structured JSON report to stdout
  --timeout <ms>          Per-test timeout in milliseconds (default: 30000)
  --bail                  Stop execution on the first test failure
  -h, --help              Show this help message

Exit codes:
  0  Success (all selected tests / verification checks passed)
  1  Failure (test failure, timeout, structural error, or strict threshold failure)
  2  Invalid CLI arguments
`;
  process.stdout.write(text);
}

function splitValues(raw) {
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseCliArgs(argv) {
  const opts = {
    tiers: [],
    all: false,
    features: [],
    tags: [],
    list: false,
    verifySuite: false,
    checkInfra: false,
    strictThresholds: false,
    json: false,
    timeoutMs: 30_000,
    bail: false,
    help: false,
  };

  function requireValue(flag, idx) {
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith("-")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  }

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eqIdx = raw.indexOf("=");
    const flag = eqIdx !== -1 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx !== -1 ? raw.slice(eqIdx + 1) : null;

    if (flag === "--help" || flag === "-h") {
      opts.help = true;
    } else if (flag === "--all") {
      opts.all = true;
    } else if (flag === "--list") {
      opts.list = true;
    } else if (flag === "--verify-suite") {
      opts.verifySuite = true;
    } else if (flag === "--check-infra") {
      opts.checkInfra = true;
      opts.verifySuite = true;
    } else if (flag === "--strict-thresholds") {
      opts.strictThresholds = true;
    } else if (flag === "--json") {
      opts.json = true;
    } else if (flag === "--bail") {
      opts.bail = true;
    } else if (flag === "--tier") {
      const val = inlineVal ?? requireValue("--tier", i);
      if (inlineVal === null) i += 1;
      for (const part of splitValues(val)) {
        const num = Number(part);
        if (!Number.isInteger(num) || !TIERS.includes(num)) {
          throw new Error(`Invalid tier '${part}' (expected 1, 2, 3, or 4)`);
        }
        if (!opts.tiers.includes(num)) opts.tiers.push(num);
      }
    } else if (flag === "--feature") {
      const val = inlineVal ?? requireValue("--feature", i);
      if (inlineVal === null) i += 1;
      for (const part of splitValues(val)) {
        const norm = part.toUpperCase();
        if (!FEATURES.includes(norm)) {
          throw new Error(`Invalid feature '${part}' (expected F1..F22)`);
        }
        if (!opts.features.includes(norm)) opts.features.push(norm);
      }
    } else if (flag === "--tag") {
      const val = inlineVal ?? requireValue("--tag", i);
      if (inlineVal === null) i += 1;
      for (const part of splitValues(val)) {
        if (!opts.tags.includes(part)) opts.tags.push(part);
      }
    } else if (flag === "--timeout") {
      const val = inlineVal ?? requireValue("--timeout", i);
      if (inlineVal === null) i += 1;
      const num = Number(val);
      if (!Number.isInteger(num) || num <= 0) {
        throw new Error(`Invalid --timeout '${val}' (expected positive integer milliseconds)`);
      }
      opts.timeoutMs = num;
    } else {
      throw new Error(`Unknown CLI option: ${raw}`);
    }
  }

  if (opts.tiers.length === 0) {
    opts.tiers = [...TIERS];
    opts.all = true;
  }

  return opts;
}

async function collectTestFiles() {
  const files = [];
  for (const tier of TIERS) {
    const tierDir = path.join(SUITES_ROOT, `tier${tier}`);
    if (!fs.existsSync(tierDir)) continue;

    async function walk(dir) {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile() && entry.name.endsWith(".test.mjs")) {
          files.push(full);
        }
      }
    }

    await walk(tierDir);
  }
  files.sort((a, b) =>
    path.relative(E2E_ROOT, a).localeCompare(path.relative(E2E_ROOT, b), "en")
  );
  return files;
}

async function discoverTests() {
  const files = await collectTestFiles();
  const rawTests = [];
  const loadErrors = [];
  const moduleSummaries = [];

  for (const file of files) {
    const rel = path.relative(E2E_ROOT, file);
    try {
      const mod = await import(pathToFileURL(file).href);
      const exported = mod.tests ?? mod.default;
      if (!Array.isArray(exported)) {
        loadErrors.push(`${rel}: expected exported 'tests' array or default array`);
        continue;
      }
      moduleSummaries.push({ file: rel, count: exported.length });
      for (const item of exported) {
        rawTests.push({ ...item, _sourceFile: rel });
      }
    } catch (err) {
      loadErrors.push(
        `${rel}: failed to import (${err instanceof Error ? err.message : String(err)})`
      );
    }
  }

  return { files, moduleSummaries, rawTests, loadErrors };
}

function filterTests(tests, opts) {
  return tests.filter((t) => {
    if (!opts.tiers.includes(t.tier)) return false;
    if (opts.features.length > 0) {
      const matchesFeature = opts.features.some(
        (f) => t.feature === f || (Array.isArray(t.features) && t.features.includes(f))
      );
      if (!matchesFeature) return false;
    }
    if (opts.tags.length > 0) {
      const matchesTag = opts.tags.some((tag) => t.tags.includes(tag));
      if (!matchesTag) return false;
    }
    return true;
  });
}

function summarizeByTierAndFeature(tests) {
  const byTier = { 1: 0, 2: 0, 3: 0, 4: 0 };
  const byFeature = Object.fromEntries(FEATURES.map((f) => [f, 0]));
  for (const t of tests) {
    byTier[t.tier] = (byTier[t.tier] ?? 0) + 1;
    for (const f of t.features ?? [t.feature]) {
      byFeature[f] = (byFeature[f] ?? 0) + 1;
    }
  }
  return { byTier, byFeature };
}

async function handleVerifySuite(opts) {
  const started = Date.now();
  const discovery = await discoverTests();
  const registry = validateTestRegistry(discovery.rawTests, {
    strictThresholds: opts.strictThresholds,
  });
  const selfcheck = await runFixturesSelfCheck({ silent: true });

  const structuralErrors = [...discovery.loadErrors, ...registry.errors];
  const structuralValid = structuralErrors.length === 0;
  const thresholdsMet = registry.thresholdsMet;
  const ok =
    structuralValid &&
    selfcheck.ok &&
    (!opts.strictThresholds || thresholdsMet);

  const report = {
    mode: "verify-suite",
    ok,
    strictThresholds: opts.strictThresholds,
    checkInfra: opts.checkInfra,
    structuralValid,
    thresholdsMet,
    durationMs: Date.now() - started,
    discoveredFiles: discovery.files.length,
    modules: discovery.moduleSummaries,
    structuralErrors,
    counts: registry.counts,
    thresholds: TIER_THRESHOLDS,
    thresholdFailures: registry.thresholdFailures,
    selfcheck,
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write("=== GravityForge E2E Suite Verification ===\n");
    process.stdout.write(`Discovered test files : ${report.discoveredFiles}\n`);
    process.stdout.write(`Discovered test cases : ${report.counts.total} (threshold >= ${TIER_THRESHOLDS.totalMinimum})\n`);
    process.stdout.write(
      `By tier               : T1=${report.counts.byTier[1]}/${TIER_THRESHOLDS[1].total}, ` +
        `T2=${report.counts.byTier[2]}/${TIER_THRESHOLDS[2].total}, ` +
        `T3=${report.counts.byTier[3]}/${TIER_THRESHOLDS[3].total}, ` +
        `T4=${report.counts.byTier[4]}/${TIER_THRESHOLDS[4].total}\n`
    );
    process.stdout.write(
      `Fixture self-checks   : ${selfcheck.passed}/${selfcheck.total} passed (${selfcheck.ok ? "OK" : "FAILED"})\n`
    );
    for (const check of selfcheck.results) {
      process.stdout.write(
        `  - ${check.name}: ${check.status.toUpperCase()} (${check.durationMs}ms)${check.error ? ` — ${check.error}` : ""}\n`
      );
    }
    if (structuralErrors.length > 0) {
      process.stdout.write(`Structural errors (${structuralErrors.length}):\n`);
      for (const err of structuralErrors) {
        process.stdout.write(`  ! ${err}\n`);
      }
    }
    process.stdout.write(
      `Threshold coverage    : ${thresholdsMet ? "COMPLETE" : `PENDING (${registry.thresholdFailures.length} gaps; strict=${opts.strictThresholds})`}\n`
    );
    process.stdout.write(`Verification result   : ${ok ? "PASS" : "FAIL"} (${report.durationMs}ms)\n`);
  }

  return ok ? 0 : 1;
}

async function handleList(opts) {
  const discovery = await discoverTests();
  const registry = validateTestRegistry(discovery.rawTests, { strictThresholds: false });
  const structuralErrors = [...discovery.loadErrors, ...registry.errors];
  const filtered = filterTests(registry.tests, opts);
  const summary = summarizeByTierAndFeature(filtered);

  const grouped = {};
  for (const tier of TIERS) {
    const tierTests = filtered.filter((t) => t.tier === tier);
    if (tierTests.length === 0) continue;
    grouped[`tier${tier}`] = {};
    for (const feat of FEATURES) {
      const featTests = tierTests.filter((t) => t.feature === feat);
      if (featTests.length === 0) continue;
      grouped[`tier${tier}`][feat] = featTests.map((t) => ({
        id: t.id,
        tier: t.tier,
        feature: t.feature,
        features: t.features,
        title: t.title,
        tags: t.tags,
        skip: t.skip,
      }));
    }
  }

  const ok = structuralErrors.length === 0;
  const payload = {
    mode: "list",
    ok,
    filters: {
      tiers: opts.tiers,
      features: opts.features,
      tags: opts.tags,
    },
    total: filtered.length,
    summary,
    structuralErrors,
    grouped,
    tests: filtered.map((t) => ({
      id: t.id,
      tier: t.tier,
      feature: t.feature,
      features: t.features,
      title: t.title,
      tags: t.tags,
      skip: t.skip,
    })),
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(`Discovered ${filtered.length} E2E test(s)\n`);
    for (const tier of TIERS) {
      const tierBucket = grouped[`tier${tier}`];
      if (!tierBucket) continue;
      process.stdout.write(`\n[Tier ${tier}]\n`);
      for (const [feat, items] of Object.entries(tierBucket)) {
        process.stdout.write(`  ${feat} (${FEATURE_NAMES[feat] ?? feat}): ${items.length}\n`);
        for (const item of items) {
          const tagSuffix = item.tags.length > 0 ? ` [${item.tags.join(", ")}]` : "";
          const skipSuffix = item.skip ? " (SKIP)" : "";
          process.stdout.write(`    - ${item.id}: ${item.title}${tagSuffix}${skipSuffix}\n`);
        }
      }
    }
    if (structuralErrors.length > 0) {
      process.stderr.write(`\nStructural errors:\n${structuralErrors.map((e) => `  ! ${e}`).join("\n")}\n`);
    }
  }

  return ok ? 0 : 1;
}

async function executeSingleTest(test, defaultTimeoutMs, repoRoot) {
  if (test.skip) {
    return {
      id: test.id,
      tier: test.tier,
      feature: test.feature,
      features: test.features,
      title: test.title,
      tags: test.tags,
      status: "skipped",
      durationMs: 0,
      skipReason: typeof test.skip === "string" ? test.skip : "skipped",
    };
  }

  const timeoutMs = test.timeoutMs ?? defaultTimeoutMs;
  const cleanups = [];
  const logs = [];
  const started = Date.now();
  let timer = null;

  const ctx = {
    testId: test.id,
    tier: test.tier,
    feature: test.feature,
    features: test.features,
    title: test.title,
    timeoutMs,
    repoRoot,
    registerCleanup(fn) {
      if (typeof fn === "function") cleanups.push(fn);
    },
    async createSandbox(sandboxOpts = {}) {
      const sb = await createWorkspaceSandbox(sandboxOpts);
      cleanups.push(() => sb.cleanup());
      return sb;
    },
    createSqlite(sqliteOpts = {}) {
      const db = createSqliteSandbox(sqliteOpts);
      cleanups.push(() => db.cleanup());
      return db;
    },
    log(...args) {
      logs.push(
        args
          .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
          .join(" ")
      );
    },
  };

  let testError = null;
  try {
    const runPromise = Promise.resolve().then(() => test.fn(ctx));
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Test '${test.id}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    await Promise.race([runPromise, timeoutPromise]);
  } catch (err) {
    testError = err;
  } finally {
    if (timer) clearTimeout(timer);
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        await cleanups[i]();
      } catch (cleanupErr) {
        if (!testError) {
          testError = new Error(
            `Cleanup failed for '${test.id}': ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`
          );
        }
      }
    }
  }

  const durationMs = Date.now() - started;
  if (testError) {
    return {
      id: test.id,
      tier: test.tier,
      feature: test.feature,
      features: test.features,
      title: test.title,
      tags: test.tags,
      status: "failed",
      durationMs,
      error: testError instanceof Error ? testError.stack || testError.message : String(testError),
      logs,
    };
  }

  return {
    id: test.id,
    tier: test.tier,
    feature: test.feature,
    features: test.features,
    title: test.title,
    tags: test.tags,
    status: "passed",
    durationMs,
    logs,
  };
}

async function handleRun(opts) {
  const started = Date.now();
  const repoRoot = findRepoRoot(E2E_ROOT);
  const discovery = await discoverTests();
  const registry = validateTestRegistry(discovery.rawTests, { strictThresholds: false });
  const structuralErrors = [...discovery.loadErrors, ...registry.errors];

  if (structuralErrors.length > 0) {
    const failReport = {
      mode: "run",
      ok: false,
      structuralErrors,
      summary: {
        total: 0,
        passed: 0,
        failed: structuralErrors.length,
        skipped: 0,
        durationMs: Date.now() - started,
        byTier: { 1: 0, 2: 0, 3: 0, 4: 0 },
        byFeature: Object.fromEntries(FEATURES.map((f) => [f, 0])),
      },
      results: [],
    };
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(failReport, null, 2)}\n`);
    } else {
      process.stderr.write(
        `Structural errors aborted run:\n${structuralErrors.map((e) => `  ! ${e}`).join("\n")}\n`
      );
    }
    return 1;
  }

  const selected = filterTests(registry.tests, opts);
  if (selected.length === 0) {
    const message = `No E2E tests matched the requested filters (tiers=${opts.tiers.join(",") || "none"}, features=${opts.features.join(",") || "any"}, tags=${opts.tags.join(",") || "any"})`;
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ mode: "run", ok: false, error: message, results: [] }, null, 2)}\n`);
    } else {
      process.stderr.write(`${message}\n`);
    }
    return 1;
  }
  const results = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  for (const test of selected) {
    const outcome = await executeSingleTest(test, opts.timeoutMs, repoRoot);
    results.push(outcome);
    if (outcome.status === "passed") passed += 1;
    else if (outcome.status === "failed") failed += 1;
    else skipped += 1;

    if (!opts.json) {
      const label = outcome.status.toUpperCase();
      process.stdout.write(`[${label}] ${outcome.id} (T${outcome.tier}/${outcome.feature}) ${outcome.title} (${outcome.durationMs}ms)\n`);
      if (outcome.status === "failed" && outcome.error) {
        process.stdout.write(`  ${outcome.error}\n`);
      }
    }

    if (opts.bail && outcome.status === "failed") {
      break;
    }
  }

  await cleanupAllSandboxes();

  const counts = summarizeByTierAndFeature(selected);
  const ok = failed === 0;
  const report = {
    mode: "run",
    ok,
    filters: {
      tiers: opts.tiers,
      features: opts.features,
      tags: opts.tags,
    },
    summary: {
      total: selected.length,
      executed: results.length,
      passed,
      failed,
      skipped,
      durationMs: Date.now() - started,
      byTier: counts.byTier,
      byFeature: counts.byFeature,
    },
    results,
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(
      `\nSummary: ${passed} passed, ${failed} failed, ${skipped} skipped (total ${selected.length}, ${report.summary.durationMs}ms)\n`
    );
  }

  return ok ? 0 : 1;
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Argument error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (opts.verifySuite) {
    const code = await handleVerifySuite(opts);
    process.exit(code);
  }

  if (opts.list) {
    const code = await handleList(opts);
    process.exit(code);
  }

  const code = await handleRun(opts);
  process.exit(code);
}

main().catch(async (err) => {
  await cleanupAllSandboxes().catch(() => {});
  process.stderr.write(`Fatal runner error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
