import readline from "node:readline";

const MAX_TEXT = 200_000;
const MAX_SCREENSHOT = 12 * 1024 * 1024;
let browser = null;
let page = null;
let loadError = null;

async function ensurePage() {
  if (page) return page;
  try {
    const { chromium } = await import("playwright");
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    return page;
  } catch (error) {
    loadError = error instanceof Error ? error.message : String(error);
    throw new Error(`Browser unavailable: ${loadError}`);
  }
}

function safeUrl(raw) {
  if (typeof raw !== "string" || raw.length > 4096) throw new Error("URL must be a string no longer than 4096 characters");
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Only http and https URLs are allowed");
  return url.href;
}

async function execute(request) {
  switch (request.action) {
    case "capabilities": {
      try { await ensurePage(); return { available: true, engine: "playwright-chromium", reason: null }; }
      catch { return { available: false, engine: "unavailable", reason: loadError || "Playwright Chromium is unavailable" }; }
    }
    case "navigate": {
      const active = await ensurePage();
      const response = await active.goto(safeUrl(request.url), { waitUntil: "domcontentloaded", timeout: 30_000 });
      return { url: active.url(), title: await active.title(), status: response?.status() ?? null };
    }
    case "domText": {
      const active = await ensurePage();
      const text = await active.locator("body").innerText({ timeout: 10_000 });
      return { url: active.url(), text: text.slice(0, MAX_TEXT), truncated: text.length > MAX_TEXT };
    }
    case "screenshot": {
      const active = await ensurePage();
      const bytes = await active.screenshot({ type: "png", fullPage: false });
      if (bytes.length > MAX_SCREENSHOT) throw new Error("Screenshot exceeds the 12 MiB limit");
      return { url: active.url(), mimeType: "image/png", base64: bytes.toString("base64") };
    }
    case "shutdown":
      await browser?.close(); browser = null; page = null; return { stopped: true };
    default: throw new Error("Unknown browser action");
  }
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", async (line) => {
  let id = null;
  try {
    const request = JSON.parse(line); id = request.id;
    const result = await execute(request);
    process.stdout.write(`${JSON.stringify({ id, ok: true, result })}\n`);
    if (request.action === "shutdown") process.exit(0);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ id, ok: false, error: error instanceof Error ? error.message : String(error) })}\n`);
  }
});
