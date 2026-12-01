import readline from "node:readline";

const pages = new Map();
let browser;
let nextPageId = 1;

async function ensureBrowser() {
  if (browser) return browser;
  const { chromium } = await import("playwright");
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.CHROME_BIN;
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  return browser;
}

async function createPage() {
  const active = await ensureBrowser();
  const page = await active.newPage({ viewport: { width: 1280, height: 800 } });
  const pageId = `page-${nextPageId++}`;
  const console = [];
  const network = [];
  page.on("console", (message) => console.push({ type: message.type(), text: message.text() }));
  page.on("response", (response) => {
    if (response.status() >= 400) network.push({ url: response.url(), status: response.status(), ok: false });
  });
  page.on("requestfailed", (request) => network.push({ url: request.url(), error: request.failure()?.errorText ?? "failed" }));
  pages.set(pageId, { page, console, network });
  return { pageId, state: pages.get(pageId) };
}

function safeUrl(raw) {
  const url = new URL(String(raw));
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only http(s) URLs are supported");
  return url.href;
}

function getPage(pageId) {
  const selected = pageId ? pages.get(pageId) : pages.values().next().value;
  if (!selected) throw new Error("Unknown browser page");
  return selected;
}

async function execute(method, params = {}) {
  if (method === "browser.navigate") {
    const { pageId, state } = await createPage();
    const response = await state.page.goto(safeUrl(params.url), { waitUntil: "domcontentloaded", timeout: 30_000 });
    return { pageId, url: state.page.url(), title: await state.page.title(), status: response?.status() ?? null };
  }
  if (method === "browser.list_pages") {
    return await Promise.all([...pages].map(async ([pageId, state]) => ({ pageId, url: state.page.url(), title: await state.page.title() })));
  }
  const pageMethods = new Set(["browser.snapshot", "browser.click", "browser.type", "browser.fill", "browser.screenshot", "browser.console", "browser.network", "browser.close"]);
  if (!pageMethods.has(method)) {
    const error = new Error(`Unknown browser method: ${method}`);
    error.code = -32601;
    throw error;
  }
  const state = getPage(params.pageId);
  if (method === "browser.snapshot") {
    const text = (await state.page.locator("body").innerText()).slice(0, 200_000);
    return { pageId: params.pageId, url: state.page.url(), title: await state.page.title(), text, console: state.console, network: state.network };
  }
  if (method === "browser.click") { await state.page.locator(params.selector).click({ timeout: params.timeoutMs ?? 10_000 }); return { clicked: true }; }
  if (method === "browser.type" || method === "browser.fill") { await state.page.locator(params.selector).fill(String(params.text ?? ""), { timeout: params.timeoutMs ?? 10_000 }); return { typed: true }; }
  if (method === "browser.screenshot") {
    const bytes = await state.page.screenshot({ type: "png", fullPage: Boolean(params.fullPage) });
    return { pageId: params.pageId, mimeType: "image/png", base64: bytes.toString("base64") };
  }
  if (method === "browser.console") return state.console;
  if (method === "browser.network") return state.network;
  if (method === "browser.close") { await state.page.close(); pages.delete(params.pageId); return { closed: true }; }
  throw new Error(`Unhandled browser method: ${method}`);
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", async (line) => {
  let id = null;
  try {
    let request;
    try { request = JSON.parse(line); }
    catch (cause) { const error = new Error("Parse error", { cause }); error.code = -32700; throw error; }
    id = request?.id ?? null;
    if (!request || typeof request !== "object" || Array.isArray(request) || typeof (request.method ?? request.action) !== "string") {
      const error = new Error("Invalid Request"); error.code = -32600; throw error;
    }
    const result = await execute(request.method ?? request.action, request.params ?? request);
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  } catch (error) {
    const code = Number.isInteger(error?.code) ? error.code : -32000;
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message: error instanceof Error ? error.message : String(error) } })}\n`);
  }
});
input.on("close", async () => { await browser?.close(); process.exit(0); });
