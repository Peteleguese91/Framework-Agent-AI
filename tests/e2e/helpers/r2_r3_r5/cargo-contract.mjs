import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { runProcess } from "../../fixtures/workspace-sandbox.mjs";

/**
 * Run `cargo metadata` for a given target triple (WITHOUT --offline) and extract
 * the resolved package graph plus kiri's direct dependency edges.
 */
export async function getCargoPlatformMetadata(repoRoot, targetTriple, options = {}) {
  const { timeoutMs = 120_000 } = options;
  const manifestPath = path.join(repoRoot, "src-tauri", "Cargo.toml");
  const args = [
    "metadata",
    "--manifest-path",
    manifestPath,
    "--format-version",
    "1",
  ];
  if (targetTriple) {
    args.push("--filter-platform", targetTriple);
  }

  const res = await runProcess("cargo", args, {
    cwd: path.join(repoRoot, "src-tauri"),
    timeoutMs,
  });

  if (res.code !== 0) {
    throw new Error(
      `cargo metadata (${targetTriple || "host"}) failed with code ${res.code}:\n${res.stderr || res.stdout}`
    );
  }

  const metadata = JSON.parse(res.stdout);
  const packages = Array.isArray(metadata.packages) ? metadata.packages : [];
  const packageMap = new Map(packages.map((p) => [p.name, p]));
  const kiriPkg =
    packages.find((p) => p.name === "kiri") ??
    packages.find((p) => p.manifest_path === manifestPath);

  const nodes = Array.isArray(metadata.resolve?.nodes) ? metadata.resolve.nodes : [];
  const kiriNode = kiriPkg
    ? nodes.find((n) => n.id === kiriPkg.id)
    : null;

  const pkgById = new Map(packages.map((p) => [p.id, p]));
  const kiriDirectDeps = [];
  if (kiriNode && Array.isArray(kiriNode.deps)) {
    for (const dep of kiriNode.deps) {
      const targetPkg = pkgById.get(dep.pkg);
      kiriDirectDeps.push({
        name: targetPkg?.name ?? dep.name,
        externName: dep.name,
        pkgId: dep.pkg,
        version: targetPkg?.version ?? null,
      });
    }
  }

  return {
    metadata,
    packages,
    packageMap,
    kiriPkg,
    kiriNode,
    kiriDirectDeps,
  };
}

/**
 * Recursively collect all `.rs` files under a directory, sorted deterministically.
 */
export async function collectRustFiles(dirPath) {
  const out = [];
  if (!fs.existsSync(dirPath)) return out;

  async function walk(current) {
    const entries = await fsp.readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".rs")) {
        out.push(full);
      }
    }
  }

  await walk(dirPath);
  return out;
}

export async function readRepoText(repoRoot, relPath) {
  return fsp.readFile(path.join(repoRoot, relPath), "utf8");
}

export function pathExists(repoRoot, relPath) {
  return fs.existsSync(path.join(repoRoot, relPath));
}
