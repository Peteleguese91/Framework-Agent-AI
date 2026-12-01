import {
  startViteServer,
  launchBrowserSession,
  createTauriBrowserInitScript,
} from "../../fixtures/workspace-sandbox.mjs";
import { makeBridgeForwarderFn } from "./git-diff-bridge.mjs";

export async function openRoadmapUiSession(ctx, options = {}) {
  const {
    commands = {},
    bridgeUrl = null,
    bridgeCommands = [],
    workspaceInfo = null,
    seedLocalStorage = {},
    viewport = { width: 1440, height: 900 },
    timeoutMs = 30_000,
  } = options;

  const vite = await startViteServer({
    repoRoot: ctx.repoRoot,
    mode: "dev", // Mandatory: dist/index.html already exists; never use "auto"
    timeoutMs: Math.min(timeoutMs, 25_000),
  });
  ctx.registerCleanup(() => vite.stop());

  const mergedCommands = {
    local_runtime_status: () => ({
      state: "STOPPED",
      logs: [],
      capabilities: {
        chat: false,
        streaming: false,
        toolCalling: false,
        toolChoiceRequired: false,
        agentMode: false,
      },
    }),
    local_runtime_hardware_profile: () => ({
      os: "linux",
      architecture: "x86_64",
      cpuThreads: 8,
      ramBytes: 17179869184,
      availableBackends: ["cpu"],
      recommendedBackend: "cpu",
    }),
    local_runtime_discovery: () => ({
      source: "mock",
      bundledBackends: ["cpu"],
      availableBackends: ["cpu"],
      recommendedBackend: "cpu",
      health: "ok",
      warnings: [],
    }),
    model_list_models: () => [],
    voice_status: () => ({ phase: "OFF", microphoneActive: false, playbackActive: false, error: null }),
    voice_disable: () => ({ phase: "OFF", microphoneActive: false, playbackActive: false, error: null }),
    voice_unload_runtime: () => null,
    voice_devices: () => [],
    voice_hardware_recommendation: () => ({
      totalMemoryGib: 16,
      cpuThreads: 8,
      supportedGpu: false,
      recommendedProfile: "LOW_RESOURCE",
    }),
    computer_status: () => ({
      authorized: false,
      platform: "linux",
      displayServer: "wayland",
      available: true,
    }),
  };

  if (workspaceInfo) {
    mergedCommands.workspace_status = new Function(
      "args",
      `return [${JSON.stringify(workspaceInfo)}, []];`
    );
  }
  if (bridgeUrl) {
    for (const cmd of bridgeCommands) {
      mergedCommands[cmd] = makeBridgeForwarderFn(cmd);
    }
  }
  for (const [cmd, handler] of Object.entries(commands)) {
    mergedCommands[cmd] = handler;
  }

  const mergedStorage = {
    "gravityforge.first-run.v1": "complete",
    ...(bridgeUrl ? { "gf.e2e.bridgeUrl": bridgeUrl } : {}),
    ...seedLocalStorage,
  };

  const initScript = createTauriBrowserInitScript({
    commands: mergedCommands,
    seedLocalStorage: mergedStorage,
  });

  const browser = await launchBrowserSession({
    url: vite.url,
    initScript,
    headless: true,
    viewport,
    timeoutMs,
  });
  ctx.registerCleanup(() => browser.close());

  async function waitForBodyText(pattern, waitMs = 10_000) {
    const regexSource = pattern instanceof RegExp ? pattern.source : String(pattern);
    const regexFlags = pattern instanceof RegExp ? pattern.flags.replace("g", "") : "i";
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const matched = await browser.evaluate(
        (src, flags) => {
          const text = document.body?.innerText ?? "";
          return new RegExp(src, flags).test(text);
        },
        regexSource,
        regexFlags
      );
      if (matched) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    const snapshot = await browser.evaluate(() => (document.body?.innerText ?? "").slice(0, 600));
    const errors = browser.getPageErrors();
    throw new Error(`Timed out waiting for body text /${regexSource}/${regexFlags}. Current body:\n${snapshot}\nPage errors: ${JSON.stringify(errors)}`);
  }

  async function clickControlByTextOrLabel(pattern) {
    const regexSource = pattern instanceof RegExp ? pattern.source : String(pattern);
    const regexFlags = pattern instanceof RegExp ? pattern.flags.replace("g", "") : "i";
    const findAndClick = () => browser.evaluate((src, flags) => {
      const re = new RegExp(src, flags);
      const candidates = [
        ...document.querySelectorAll("button, [role='tab'], [role='button'], a, summary"),
      ];
      const ordered = [...candidates].sort((a, b) => Number(Boolean(b.getAttribute("aria-label") || b.getAttribute("title"))) - Number(Boolean(a.getAttribute("aria-label") || a.getAttribute("title"))));
      for (const el of ordered) {
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const label = [
          el.getAttribute("aria-label"),
          el.getAttribute("title"),
          el.textContent,
        ]
          .filter(Boolean)
          .join(" ")
          .trim();
        if (re.test(label)) {
          el.click();
          return label;
        }
      }
      return null;
    }, regexSource, regexFlags);

    let clicked = null;
    const deadline = Date.now() + 10_000;
    while (!clicked && Date.now() < deadline) {
      clicked = await findAndClick();
      if (!clicked) {
        const menuLabels = await browser.evaluate(() =>
          [...document.querySelectorAll(".desktop-menu .menu-title")].map((item) => item.textContent?.trim()).filter(Boolean)
        );
        for (const label of menuLabels) {
          await browser.evaluate((text) => {
            [...document.querySelectorAll(".desktop-menu .menu-title")]
              .find((item) => item.textContent?.trim() === text)?.click();
          }, label);
          await new Promise((resolve) => setTimeout(resolve, 40));
          clicked = await findAndClick();
          if (clicked) break;
        }
      }
      if (!clicked) await new Promise((resolve) => setTimeout(resolve, 100));
    }

    if (!clicked) {
      const available = await browser.evaluate(() =>
        [...document.querySelectorAll("button, [role='tab'], [role='button']")]
          .map((e) => (e.getAttribute("aria-label") || e.textContent || "").trim())
          .filter(Boolean)
          .slice(0, 25)
      );
      const body = await browser.evaluate(() => (document.body?.innerText ?? "").slice(0, 500));
      const errors = browser.getPageErrors();
      throw new Error(
        `No visible clickable control matched /${regexSource}/${regexFlags}. Available: ${JSON.stringify(available)}. Body: ${JSON.stringify(body)}. Page errors: ${JSON.stringify(errors)}`
      );
    }
    // A DOM click returns before React event handlers that await Tauri IPC have
    // settled. Give the action a short turn so callers can safely inspect the
    // resulting native state immediately after this helper resolves.
    await new Promise((resolve) => setTimeout(resolve, 150));
    return clicked;
  }

  async function fillInputByPattern(pattern, value) {
    const regexSource = pattern instanceof RegExp ? pattern.source : String(pattern);
    const regexFlags = pattern instanceof RegExp ? pattern.flags.replace("g", "") : "i";
    const ok = await browser.evaluate(
      (src, flags, val) => {
        const re = new RegExp(src, flags);
        const inputs = [...document.querySelectorAll("input, textarea")];
        for (const el of inputs) {
          const style = window.getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden") continue;
          const id = el.id;
          const labelEl = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null;
          const desc = [
            el.getAttribute("aria-label"),
            el.getAttribute("placeholder"),
            el.getAttribute("name"),
            labelEl?.textContent,
          ]
            .filter(Boolean)
            .join(" ");
          if (re.test(desc)) {
            const proto = el.tagName === "TEXTAREA"
              ? window.HTMLTextAreaElement.prototype
              : window.HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
            if (setter) setter.call(el, val);
            else el.value = val;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            return true;
          }
        }
        return false;
      },
      regexSource,
      regexFlags,
      String(value)
    );
    if (!ok) {
      throw new Error(`No visible input/textarea matched /${regexSource}/${regexFlags}`);
    }
  }

  async function getInvocations() {
    return browser.evaluate(() => window.__GF_E2E_TAURI__?.getInvocations?.() ?? []);
  }

  async function reload() {
    await browser.goto(vite.url);
  }

  function assertNoPageErrors() {
    const errs = browser.getPageErrors();
    if (errs.length > 0) {
      throw new Error(`Browser page errors detected: ${JSON.stringify(errs)}`);
    }
  }

  return {
    vite,
    browser,
    waitForBodyText,
    clickControlByTextOrLabel,
    fillInputByPattern,
    getInvocations,
    reload,
    assertNoPageErrors,
  };
}
