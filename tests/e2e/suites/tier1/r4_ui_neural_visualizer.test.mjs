import {
  assert,
  assertEqual,
  assertEventually,
  defineSuite,
} from "../../fixtures/test-contracts.mjs";
import { computeFrameDiff, withAppBrowser } from "../../helpers/ui_t3/ui-harness.mjs";

const ROADMAP_MODULES = [
  { name: "Git", pattern: "\\bgit\\b" },
  { name: "Diff/Changes", pattern: "\\b(diff|changes)\\b" },
  { name: "Browser", pattern: "\\bbrowser\\b" },
  { name: "Vision/OCR", pattern: "\\b(vision|ocr)\\b" },
  { name: "Memory/RAG", pattern: "\\b(memory|rag)\\b" },
  { name: "Sub-agents", pattern: "\\bsub[- ]?agents?\\b" },
  { name: "MCP/Plugins", pattern: "\\b(mcp|plugins?)\\b" },
];

export const tests = defineSuite([
  {
    id: "F21-T1-01",
    tier: 1,
    feature: "F21",
    title: "Startup shell renders cleanly with header, composer, and neural canvas",
    tags: ["ui", "r4", "f21"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, { viewport: { width: 1440, height: 900 } }, async ({ browser, app }) => {
        app.assertNoPageErrors("F21-T1-01");
        assertEqual(app.getConsoleErrors().length, 0, "Expected 0 console.error messages on startup");

        const domCheck = await browser.evaluate(() => {
          const root = document.getElementById("root");
          const header = document.querySelector("header, [role='banner'], nav");
          const composer = document.querySelector("textarea, [role='textbox'], input[type='text']");
          const headerRect = header ? header.getBoundingClientRect() : null;
          const composerRect = composer ? composer.getBoundingClientRect() : null;
          return {
            rootChildren: root ? root.children.length : 0,
            hasHeader: Boolean(header && headerRect && headerRect.width > 0 && headerRect.height > 0),
            hasComposer: Boolean(composer && composerRect && composerRect.width > 0 && composerRect.height > 0),
          };
        });

        assert(domCheck.rootChildren >= 1, "Expected #root to mount children");
        assert(domCheck.hasHeader, "Expected visible header/nav region on startup");
        assert(domCheck.hasComposer, "Expected visible AI prompt composer on startup");

        const canvasInfo = await app.findNeuralCanvas();
        assert(canvasInfo.found, "Expected visible neural network <canvas> on startup");
        assert(
          canvasInfo.primary.rect.width >= 60 && canvasInfo.primary.rect.height >= 40,
          `Neural <canvas> too small: ${JSON.stringify(canvasInfo.primary?.rect)}`
        );

        const layout = await app.measureLayout();
        assert(
          layout.scrollWidth <= layout.innerWidth,
          `Horizontal overflow detected: scrollWidth=${layout.scrollWidth} > innerWidth=${layout.innerWidth}`
        );
        assertEqual(
          layout.overlapPairs.length,
          0,
          `Overlapping controls detected: ${JSON.stringify(layout.overlapPairs)}`
        );
      });
    },
  },

  {
    id: "F21-T1-02",
    tier: 1,
    feature: "F21",
    title: "All 7 roadmap modules (Git, Diff, Browser, Vision, Memory, Sub-agents, MCP) are navigable",
    tags: ["ui", "r4", "f21", "roadmap"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, { viewport: { width: 1440, height: 900 } }, async ({ browser, app }) => {
        for (const mod of ROADMAP_MODULES) {
          const clicked = await app.clickByPattern(mod.pattern, "i");
          assert(clicked.found, `Expected navigable control for roadmap module '${mod.name}'`);
          app.assertNoPageErrors(`F21-T1-02 after clicking ${mod.name}`);

          const panelCheck = await browser.evaluate((rxSrc) => {
            const rx = new RegExp(rxSrc, "i");
            const activePanel =
              document.querySelector("[role='tabpanel'], [role='region'], main, section[aria-label]") ??
              document.body;
            const rect = activePanel.getBoundingClientRect();
            const text = (document.body.innerText || "").trim();
            return {
              width: rect.width,
              height: rect.height,
              hasMatchingContent: rx.test(text),
              scrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
            };
          }, mod.pattern);

          assert(panelCheck.width > 0 && panelCheck.height > 0, `Module '${mod.name}' panel has zero size`);
          assert(panelCheck.hasMatchingContent, `Module '${mod.name}' view content did not render`);
          assert(
            panelCheck.scrollWidth <= panelCheck.innerWidth,
            `Horizontal overflow in '${mod.name}': ${panelCheck.scrollWidth} > ${panelCheck.innerWidth}`
          );
        }
      });
    },
  },

  {
    id: "F21-T1-03",
    tier: 1,
    feature: "F21",
    title: "Multi-model settings workflow exposes all 4 providers and saves cleanly",
    tags: ["ui", "r4", "f21", "models"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, {}, async ({ browser, app }) => {
        const opened = await app.clickByPattern("model runtime", "i");
        assert(opened.found, "Expected settings button in redesigned UI");

        await browser.waitForSelector("[role='dialog'], [aria-label*='settings' i]", 5000);

        const providersCheck = await browser.evaluate(() => {
          const expected = ["gravityforge-local", "ollama", "lm-studio", "openai-compatible"];
          const dialog = document.querySelector("[role='dialog']") ?? document.body;
          const optionValues = [...dialog.querySelectorAll("option, [role='option'], button, input[type='radio']")]
            .map((el) => `${el.getAttribute("value") || ""} ${el.textContent || ""}`.toLowerCase());
          const found = expected.filter((p) => optionValues.some((txt) => txt.includes(p)));
          return { expected, found, optionValues };
        });

        assertEqual(
          providersCheck.found.length,
          4,
          `Expected all 4 providers (gravityforge-local, ollama, lm-studio, openai-compatible), found: ${JSON.stringify(providersCheck.found)}`
        );

        const switched = await browser.evaluate(() => {
          const dialog = document.querySelector("[role='dialog']") ?? document.body;
          const select = [...dialog.querySelectorAll("select")].find((s) =>
            [...s.options].some((o) => o.value === "openai-compatible")
          );
          if (select) {
            const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
            setter?.call(select, "openai-compatible");
            select.dispatchEvent(new Event("change", { bubbles: true }));
            return true;
          }
          return false;
        });
        assert(switched, "Expected provider selector to switch cleanly to openai-compatible");

        const saved = await app.clickByPattern("^save$|save settings|apply", "i");
        assert(saved.found, "Expected Save control inside model settings dialog");
        app.assertNoPageErrors("F21-T1-03 after save");
      });
    },
  },

  {
    id: "F21-T1-04",
    tier: 1,
    feature: "F21",
    title: "Theme toggle updates computed surface colors and keyboard Tab navigation traverses shell",
    tags: ["ui", "r4", "f21", "a11y"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, {}, async ({ browser, app }) => {
        const readThemeState = () =>
          browser.evaluate(() => {
            const root = document.documentElement;
            const bodyStyle = getComputedStyle(document.body);
            return {
              themeAttr: root.dataset.theme || document.body.dataset.theme || root.className || "",
              bg: bodyStyle.backgroundColor,
              color: bodyStyle.color,
            };
          });

        const initial = await readThemeState();
        const toggled = await app.clickByPattern("theme|dark|light|appearance", "i");
        assert(toggled.found, "Expected visible theme toggle button");

        const afterToggle = await readThemeState();
        assert(
          afterToggle.bg !== initial.bg || afterToggle.color !== initial.color || afterToggle.themeAttr !== initial.themeAttr,
          `Theme toggle did not alter surface colors or theme attribute: before=${JSON.stringify(initial)} after=${JSON.stringify(afterToggle)}`
        );

        const canvasAfter = await app.findNeuralCanvas();
        assert(canvasAfter.found, "Neural <canvas> must stay visible after theme toggle");
        const layoutAfter = await app.measureLayout();
        assertEqual(layoutAfter.overlapPairs.length, 0, "Expected zero overlaps after theme toggle");

        await app.clickByPattern("theme|dark|light|appearance", "i");

        const focusedTags = [];
        for (let i = 0; i < 6; i += 1) {
          await app.pressTab(1);
          const active = await browser.evaluate(() => {
            const el = document.activeElement;
            if (!el || el === document.body) return null;
            return `${el.tagName}:${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 32)}`;
          });
          if (active) focusedTags.push(active);
        }
        const uniqueFocused = new Set(focusedTags);
        assert(
          uniqueFocused.size >= 3,
          `Expected keyboard Tab navigation to traverse >= 3 interactive controls, got: ${JSON.stringify([...uniqueFocused])}`
        );
        app.assertNoPageErrors("F21-T1-04");
      });
    },
  },

  {
    id: "F21-T1-05",
    tier: 1,
    feature: "F21",
    title: "Agent mode selector and streamlined voice enablement work without 5s mic self-test gate",
    tags: ["ui", "r4", "f21", "voice"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, { agentReady: true, voiceReady: true }, async ({ browser, app }) => {
        const agentClick = await app.clickByPattern("^agent$", "i");
        assert(agentClick.found, "Expected enabled Agent mode selector button");

        const autoClick = await app.clickByPattern("^autonomous$", "i");
        assert(autoClick.found, "Expected enabled Autonomous mode selector button");

        await app.clickByPattern("^ask$", "i");

        await app.clearInvocations();
        const voiceBtn = await app.clickByPattern("voice.*enable|enable.*voice|voice features", "i");
        assert(voiceBtn.found, "Expected visible voice enablement control");

        await assertEventually(async () => {
          const invs = await app.getInvocations();
          return invs.some((i) => i.cmd === "voice_enable");
        }, { timeoutMs: 4000, message: "Expected voice_enable IPC invocation after enabling voice" });

        const invs = await app.getInvocations();
        assert(
          !invs.some((i) => i.cmd === "voice_microphone_self_test"),
          "Streamlined voice flow must NOT require 5s voice_microphone_self_test on enable"
        );

        const pttCheck = await browser.evaluate(() => {
          const buttons = [...document.querySelectorAll("button")];
          const ptt = buttons.find((b) => /hold to talk|push[- ]to[- ]talk|\btalk\b/i.test(`${b.textContent || ""} ${b.getAttribute("aria-label") || ""}`));
          return ptt ? { found: true, disabled: ptt.disabled, text: ptt.textContent?.trim() } : { found: false };
        });

        assert(pttCheck.found, "Expected Push-to-Talk control to appear after enabling voice");
        assertEqual(
          pttCheck.disabled,
          false,
          `Push-to-Talk must be immediately enabled without 5s mic self-test gate (got disabled=${pttCheck.disabled})`
        );
        app.assertNoPageErrors("F21-T1-05");
      });
    },
  },

  {
    id: "F22-T1-01",
    tier: 1,
    feature: "F22",
    title: "Startup <canvas> renders a non-blank spatially distributed dot-network immediately on load",
    tags: ["ui", "neural", "r4", "f22"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, { viewport: { width: 1440, height: 900 } }, async ({ app }) => {
        app.assertNoPageErrors("F22-T1-01");
        const canvasInfo = await app.findNeuralCanvas();
        assert(canvasInfo.found, "Expected visible startup neural <canvas> without opening submenus");
        assert(canvasInfo.primary.rect.width >= 60 && canvasInfo.primary.rect.height >= 40, "Neural <canvas> must be >= 60x40");

        const sample = await app.sampleNeuralFrames(4, 35);
        assert(sample.found, "Failed to sample neural <canvas> pixels");
        assert(
          sample.nonBgRatio >= 0.005 && sample.nonBgRatio <= 0.90,
          `Expected non-blank dot-network pixel ratio in [0.005, 0.90], got ${sample.nonBgRatio}`
        );
        assert(
          sample.quadrantCoverage >= 3,
          `Expected dot-network spread across >= 3 canvas quadrants, got ${sample.quadrantCoverage}`
        );
        assert(
          sample.distinctColorCount >= 2,
          `Expected >= 2 distinct colors in neural canvas, got ${sample.distinctColorCount}`
        );

        const listenerCount = await app.getAudioListenerCount();
        assert(
          listenerCount >= 1,
          `Expected active 'voice-audio-level' Tauri listener on startup, got ${listenerCount}`
        );
      });
    },
  },

  {
    id: "F22-T1-02",
    tier: 1,
    feature: "F22",
    title: "Neural visualizer reacts in real time to voice-audio-level TTS speech bursts",
    tags: ["ui", "neural", "r4", "f22", "voice"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, {}, async ({ app }) => {
        const listenerCount = await app.getAudioListenerCount();
        assert(listenerCount >= 1, `Expected 'voice-audio-level' listener >= 1, got ${listenerCount}`);

        await app.emitAudioLevel({
          source: "tts",
          rms: 0,
          peak: 0,
          bands: [0, 0, 0, 0, 0, 0, 0, 0],
          phase: "IDLE",
          timestampMs: Date.now(),
        });
        const idle = await app.sampleNeuralFrames(6, 40);
        assert(idle.found, "Neural <canvas> not found");

        const burstPromise = app.emitAudioBurst({
          durationMs: 450,
          hz: 30,
          makePayload: (tick) => ({
            source: "tts",
            rms: 0.72 + 0.18 * Math.abs(Math.sin(tick * 0.7)),
            peak: 0.95,
            bands: [0.88, 0.75, 0.68, 0.54, 0.45, 0.35, 0.25, 0.18],
            phase: "SPEAKING",
            timestampMs: Date.now(),
          }),
        });
        const speak = await app.sampleNeuralFrames(6, 45);
        await burstPromise;

        const crossPhaseDiff = computeFrameDiff(idle.lastSampleDigest, speak.lastSampleDigest);
        assert(
          crossPhaseDiff > 0.002,
          `Expected measurable pixel change during TTS speech burst, got crossPhaseDiff=${crossPhaseDiff}`
        );
        assert(
          speak.meanActiveLuminance > idle.meanActiveLuminance * 1.03 ||
            speak.meanFrameDelta > idle.meanFrameDelta * 1.15,
          `Expected speech visual energy/motion increase: idle=(lum=${idle.meanActiveLuminance.toFixed(2)}, delta=${idle.meanFrameDelta.toFixed(4)}), speak=(lum=${speak.meanActiveLuminance.toFixed(2)}, delta=${speak.meanFrameDelta.toFixed(4)})`
        );
        app.assertNoPageErrors("F22-T1-02");
      });
    },
  },

  {
    id: "F22-T1-03",
    tier: 1,
    feature: "F22",
    title: "Neural visualizer returns smoothly to calm/idle state after AI speech ends",
    tags: ["ui", "neural", "r4", "f22"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, {}, async ({ app }) => {
        const listenerCount = await app.getAudioListenerCount();
        assert(listenerCount >= 1, `Expected 'voice-audio-level' listener >= 1, got ${listenerCount}`);

        const burstPromise = app.emitAudioBurst({
          durationMs: 360,
          hz: 30,
          makePayload: () => ({
            source: "tts",
            rms: 0.85,
            peak: 0.98,
            bands: [0.9, 0.85, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2],
            phase: "SPEAKING",
            timestampMs: Date.now(),
          }),
        });
        const speak = await app.sampleNeuralFrames(6, 40);
        await burstPromise;

        await app.emitAudioLevel({
          source: "tts",
          rms: 0,
          peak: 0,
          bands: [0, 0, 0, 0, 0, 0, 0, 0],
          phase: "IDLE",
          timestampMs: Date.now(),
        });
        await new Promise((r) => setTimeout(r, 500));
        const postIdle = await app.sampleNeuralFrames(6, 40);

        assert(postIdle.nonBgRatio > 0.005, `Canvas became blank after speech ended (${postIdle.nonBgRatio})`);
        assert(
          postIdle.meanActiveLuminance <= speak.meanActiveLuminance * 1.02 &&
            postIdle.meanFrameDelta <= speak.meanFrameDelta * 1.05,
          `Visualizer did not calm down after IDLE: speak=(lum=${speak.meanActiveLuminance.toFixed(2)}, delta=${speak.meanFrameDelta.toFixed(4)}), postIdle=(lum=${postIdle.meanActiveLuminance.toFixed(2)}, delta=${postIdle.meanFrameDelta.toFixed(4)})`
        );
        app.assertNoPageErrors("F22-T1-03");
      });
    },
  },

  {
    id: "F22-T1-04",
    tier: 1,
    feature: "F22",
    title: "Neural visualizer scales cleanly on HiDPI (deviceScaleFactor: 2) displays",
    tags: ["ui", "neural", "r4", "f22", "hidpi"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, {}, async ({ browser, app }) => {
        await app.setViewport(1440, 900, 2);
        const dpr = await browser.evaluate(() => window.devicePixelRatio);
        assertEqual(dpr, 2, `Expected devicePixelRatio === 2, got ${dpr}`);

        const canvasInfo = await app.findNeuralCanvas();
        assert(canvasInfo.found, "Expected visible neural <canvas> at DPR=2");
        assert(
          canvasInfo.primary.width >= Math.floor(canvasInfo.primary.rect.width * 1.5) &&
            canvasInfo.primary.height >= Math.floor(canvasInfo.primary.rect.height * 1.5),
          `Canvas backing store did not scale for DPR=2: attr=${canvasInfo.primary.width}x${canvasInfo.primary.height}, rect=${canvasInfo.primary.rect.width}x${canvasInfo.primary.rect.height}`
        );

        const sample = await app.sampleNeuralFrames(3, 35);
        assert(sample.nonBgRatio > 0.005, "HiDPI canvas must remain non-blank");
        app.assertNoPageErrors("F22-T1-04");
      });
    },
  },

  {
    id: "F22-T1-05",
    tier: 1,
    feature: "F22",
    title: "Neural visualizer stays mounted, visible, and speech-reactive across theme and mode switches",
    tags: ["ui", "neural", "r4", "f22"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, {}, async ({ app }) => {
        assert((await app.getAudioListenerCount()) >= 1, "Expected 'voice-audio-level' listener >= 1");

        const toggled = await app.clickByPattern("theme|dark|light|appearance", "i");
        assert(toggled.found, "Expected theme toggle control");

        const switchedMode = await app.clickByPattern("^agent$", "i");
        assert(switchedMode.found, "Expected Agent mode control");

        const canvasInfo = await app.findNeuralCanvas();
        assert(canvasInfo.found, "Neural <canvas> must stay mounted across theme and mode switches");

        const idle = await app.sampleNeuralFrames(4, 35);
        assert(idle.nonBgRatio > 0.005, "Neural <canvas> blank after theme+mode switch");

        const burst = app.emitAudioBurst({
          durationMs: 360,
          hz: 30,
          makePayload: () => ({
            source: "tts",
            rms: 0.82,
            peak: 0.94,
            bands: [0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1],
            phase: "SPEAKING",
            timestampMs: Date.now(),
          }),
        });
        const speak = await app.sampleNeuralFrames(5, 40);
        await burst;

        const diff = computeFrameDiff(idle.lastSampleDigest, speak.lastSampleDigest);
        assert(diff > 0.002, `Neural <canvas> stopped reacting after theme/mode switch (diff=${diff})`);
        app.assertNoPageErrors("F22-T1-05");
      });
    },
  },
]);
