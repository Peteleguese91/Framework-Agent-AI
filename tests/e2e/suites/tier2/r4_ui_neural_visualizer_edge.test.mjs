import {
  assert,
  assertEqual,
  defineSuite,
} from "../../fixtures/test-contracts.mjs";
import { computeFrameDiff, withAppBrowser } from "../../helpers/ui_t3/ui-harness.mjs";

const ROADMAP_PATTERNS = [
  "\\bgit\\b",
  "\\b(diff|changes)\\b",
  "\\bbrowser\\b",
  "\\b(vision|ocr)\\b",
  "\\b(memory|rag)\\b",
  "\\bsub[- ]?agents?\\b",
  "\\b(mcp|plugins?)\\b",
];

export const tests = defineSuite([
  {
    id: "F21-T2-01",
    tier: 2,
    feature: "F21",
    title: "Narrow and compact viewports (900x700 and 768x640) preserve composer and neural canvas without overlap",
    tags: ["ui", "r4", "f21", "responsive", "edge"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, { viewport: { width: 1440, height: 900 } }, async ({ browser, app }) => {
        for (const [w, h] of [[900, 700], [768, 640]]) {
          await app.setViewport(w, h, 1);
          const check = await browser.evaluate((vw, vh) => {
            const composer = document.querySelector("textarea, [role='textbox'], input[type='text']");
            const compRect = composer ? composer.getBoundingClientRect() : null;
            const compStyle = composer ? getComputedStyle(composer) : null;
            const compVisible = Boolean(
              composer &&
                compStyle &&
                compStyle.display !== "none" &&
                compStyle.visibility !== "hidden" &&
                compRect &&
                compRect.width > 0 &&
                compRect.height > 0 &&
                compRect.right <= vw + 4
            );
            return {
              compVisible,
              scrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
              vh,
            };
          }, w, h);

          assert(check.compVisible, `AI composer was hidden or clipped at ${w}x${h}`);
          assert(
            check.scrollWidth <= check.innerWidth,
            `Horizontal overflow at ${w}x${h}: ${check.scrollWidth} > ${check.innerWidth}`
          );

          const canvas = await app.findNeuralCanvas();
          assert(canvas.found, `Neural <canvas> must stay visible at ${w}x${h}`);
          const layout = await app.measureLayout();
          assertEqual(
            layout.overlapPairs.length,
            0,
            `Controls overlapped at ${w}x${h}: ${JSON.stringify(layout.overlapPairs)}`
          );
        }
        app.assertNoPageErrors("F21-T2-01");
      });
    },
  },

  {
    id: "F21-T2-02",
    tier: 2,
    feature: "F21",
    title: "Cold first-run (empty localStorage and empty SQLite) mounts cleanly without crash",
    tags: ["ui", "r4", "f21", "cold-start", "edge"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(
        ctx,
        {
          seedLocalStorage: {},
          commands: {
            db_list_sessions: () => [],
            db_list_provider_profiles: () => [],
          },
        },
        async ({ browser, app }) => {
          app.assertNoPageErrors("F21-T2-02 cold start");
          const rootChildren = await browser.evaluate(() => document.getElementById("root")?.children.length ?? 0);
          assert(rootChildren >= 1, "Expected #root to mount on cold first-run");

          const hasDialog = await browser.evaluate(() => Boolean(document.querySelector("[role='dialog']")));
          if (hasDialog) {
            const closeBtn = await app.clickByPattern("close|dismiss|skip|later|cancel|×", "i");
            if (closeBtn.found) {
              const remaining = await browser.evaluate(() => document.querySelectorAll("[role='dialog']").length);
              assertEqual(remaining, 0, "Expected first-run dialog to dismiss cleanly");
            }
          }

          const canvas = await app.findNeuralCanvas();
          assert(canvas.found, "Expected visible neural <canvas> on cold first-run");
          const sample = await app.sampleNeuralFrames(3, 35);
          assert(sample.nonBgRatio > 0.005, "Neural <canvas> must render non-blank network on cold start");
          app.assertNoPageErrors("F21-T2-02");
        }
      );
    },
  },

  {
    id: "F21-T2-03",
    tier: 2,
    feature: "F21",
    title: "Backend IPC failure resilience renders non-crashing fallback UI",
    tags: ["ui", "r4", "f21", "resilience", "edge"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const rejectIpc = () => Promise.reject(new Error("IPC unavailable"));
      await withAppBrowser(
        ctx,
        {
          commands: {
            workspace_status: rejectIpc,
            db_list_sessions: rejectIpc,
            db_list_provider_profiles: rejectIpc,
            git_status: rejectIpc,
            mcp_list_servers: rejectIpc,
            voice_status: rejectIpc,
            computer_status: rejectIpc,
          },
        },
        async ({ browser, app }) => {
          app.assertNoPageErrors("F21-T2-03 IPC rejection");
          const mounted = await browser.evaluate(() => {
            const root = document.getElementById("root");
            return Boolean(root && root.children.length > 0 && (root.innerText || "").trim().length > 0);
          });
          assert(mounted, "Expected non-empty fallback UI when backend IPC commands reject");

          const canvas = await app.findNeuralCanvas();
          assert(canvas.found, "Neural <canvas> must stay mounted even when backend IPC rejects");
          const sample = await app.sampleNeuralFrames(3, 35);
          assert(sample.nonBgRatio > 0.005, "Neural <canvas> must remain non-blank under IPC failure");
        }
      );
    },
  },

  {
    id: "F21-T2-04",
    tier: 2,
    feature: "F21",
    title: "Rapid module switching and repeated Settings modal open/close stress test",
    tags: ["ui", "r4", "f21", "stress", "edge"],
    timeoutMs: 60_000,
    async fn(ctx) {
      await withAppBrowser(ctx, {}, async ({ browser, app }) => {
        for (let pass = 0; pass < 2; pass += 1) {
          for (const pat of ROADMAP_PATTERNS) {
            const clicked = await app.clickByPattern(pat, "i");
            assert(clicked.found, `Missing roadmap module control for pattern ${pat} on pass ${pass + 1}`);
          }
        }

        for (let i = 0; i < 5; i += 1) {
          const openBtn = await app.clickByPattern("model settings|settings|runtime", "i");
          assert(openBtn.found, `Expected settings button on iteration ${i + 1}`);
          const dialogCount = await browser.evaluate(() => document.querySelectorAll("[role='dialog']").length);
          assert(dialogCount <= 1, `Duplicate dialogs mounted: ${dialogCount}`);
          const closeBtn = await app.clickByPattern("close.*settings|close|cancel|×", "i");
          assert(closeBtn.found, "Expected close button inside settings modal");
        }

        const remainingDialogs = await browser.evaluate(() => document.querySelectorAll("[role='dialog']").length);
        assertEqual(remainingDialogs, 0, "Expected 0 open dialogs after close cycle");
        app.assertNoPageErrors("F21-T2-04 stress");
        assertEqual(app.getConsoleErrors().length, 0, "Expected 0 console errors during rapid UI stress");
      });
    },
  },

  {
    id: "F21-T2-05",
    tier: 2,
    feature: "F21",
    title: "Long unspaced token and HTML/XSS payload in prompt composer do not execute or break layout",
    tags: ["ui", "r4", "f21", "security", "xss", "edge"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const seededSettings = JSON.stringify({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:19999/v1",
        model: "mock-model",
        temperature: 0.7,
        topP: 0.8,
        topK: null,
        repetitionPenalty: null,
        contextLength: 32768,
        maxOutputTokens: 2048,
        timeoutMs: 10000,
        retryOnce: false,
        capabilities: {
          supportsTools: true,
          supportsVision: false,
          supportsStreaming: false,
          supportsReasoning: false,
          contextWindow: 32768,
          maxOutputTokens: 2048,
        },
      });
      await withAppBrowser(
        ctx,
        {
          seedLocalStorage: {
            "gravityforge.first-run.v1": "complete",
            "gravityforge.models.v1": seededSettings,
          },
          commands: {
            db_list_provider_profiles: () => [
              {
                id: "prof-1",
                name: "Mock Cloud",
                provider: "openai-compatible",
                baseUrl: "http://127.0.0.1:19999/v1",
                model: "mock-model",
                config: {},
                capabilities: { supportsTools: true },
                isDefault: true,
                hasApiKey: true,
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            ],
            model_list_models: () => [{ id: "mock-model", ownedBy: "mock" }],
          },
        },
        async ({ browser, app }) => {
          const xssPayload = `<img src=x onerror="window.__gfXss=1"> ${"X".repeat(500)}`;
          await browser.type("textarea, [role='textbox']", xssPayload);

          const sendClicked = await app.clickByPattern("^send$|^start$|submit", "i");
          if (sendClicked.found) {
            await new Promise((r) => setTimeout(r, 150));
          }

          const check = await browser.evaluate(() => ({
            xssFlag: window.__gfXss,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          }));

          assertEqual(check.xssFlag, undefined, "XSS payload executed in DOM!");
          assert(
            check.scrollWidth <= check.innerWidth,
            `Long unspaced token broke horizontal layout: ${check.scrollWidth} > ${check.innerWidth}`
          );

          const canvas = await app.findNeuralCanvas();
          assert(canvas.found, "Neural <canvas> must remain visible after long/XSS prompt submission");
          app.assertNoPageErrors("F21-T2-05");
        }
      );
    },
  },

  {
    id: "F22-T2-01",
    tier: 2,
    feature: "F22",
    title: "Boundary and malformed voice-audio-level payloads do not crash canvas and recover cleanly",
    tags: ["ui", "neural", "r4", "f22", "edge"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, {}, async ({ browser, app }) => {
        assert((await app.getAudioListenerCount()) >= 1, "Expected 'voice-audio-level' listener >= 1");

        await browser.evaluate(() => {
          const emit = (p) => window.__GF_E2E_TAURI__.emit("voice-audio-level", p);
          emit(null);
          emit({});
          emit({ source: "tts", rms: Number.NaN, peak: Number.POSITIVE_INFINITY, bands: [10, -5, Number.NaN], phase: "SPEAKING" });
          emit({ source: "tts", rms: 999, peak: -999, bands: [], phase: "SPEAKING", timestampMs: -1 });
        });

        await new Promise((r) => setTimeout(r, 120));
        app.assertNoPageErrors("F22-T2-01 malformed payloads");

        const canvasAfterBad = await app.findNeuralCanvas();
        assert(canvasAfterBad.found, "Neural <canvas> disappeared after malformed payloads");
        assert(
          canvasAfterBad.primary.width > 0 && canvasAfterBad.primary.height > 0,
          "Canvas dimensions corrupted after malformed payloads"
        );

        const idle = await app.sampleNeuralFrames(3, 35);
        assert(idle.nonBgRatio > 0.005, "Canvas became blank after malformed payloads");

        const burst = app.emitAudioBurst({
          durationMs: 320,
          hz: 30,
          makePayload: () => ({
            source: "tts",
            rms: 0.8,
            peak: 0.92,
            bands: [0.85, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1],
            phase: "SPEAKING",
            timestampMs: Date.now(),
          }),
        });
        const recovered = await app.sampleNeuralFrames(5, 40);
        await burst;

        const diff = computeFrameDiff(idle.lastSampleDigest, recovered.lastSampleDigest);
        assert(diff > 0.001, `Canvas did not recover reactivity after malformed payloads (diff=${diff})`);
        app.assertNoPageErrors("F22-T2-01 recovery");
      });
    },
  },

  {
    id: "F22-T2-02",
    tier: 2,
    feature: "F22",
    title: "High-frequency 60 Hz burst followed by INTERRUPTED and OFF barge-in recovers cleanly",
    tags: ["ui", "neural", "r4", "f22", "barge-in", "edge"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, {}, async ({ app }) => {
        assert((await app.getAudioListenerCount()) >= 1, "Expected 'voice-audio-level' listener >= 1");

        await app.emitAudioBurst({
          durationMs: 1000,
          hz: 60,
          makePayload: (tick) => ({
            source: "tts",
            rms: 0.6 + 0.3 * Math.abs(Math.sin(tick)),
            peak: 0.96,
            bands: [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2],
            phase: "SPEAKING",
            timestampMs: Date.now(),
          }),
        });

        await app.emitAudioLevel({ source: "tts", rms: 0, peak: 0, bands: [], phase: "INTERRUPTED", timestampMs: Date.now() });
        await app.emitAudioLevel({ source: "tts", rms: 0, peak: 0, bands: [], phase: "OFF", timestampMs: Date.now() });
        await new Promise((r) => setTimeout(r, 150));

        const calm = await app.sampleNeuralFrames(4, 35);
        assert(calm.nonBgRatio > 0.005, "Canvas blank after INTERRUPTED -> OFF barge-in");

        const burst2 = app.emitAudioBurst({
          durationMs: 320,
          hz: 30,
          makePayload: () => ({
            source: "tts",
            rms: 0.85,
            peak: 0.95,
            bands: [0.9, 0.8, 0.65, 0.5, 0.4, 0.3, 0.2, 0.1],
            phase: "SPEAKING",
            timestampMs: Date.now(),
          }),
        });
        const pulse = await app.sampleNeuralFrames(5, 40);
        await burst2;

        const diff = computeFrameDiff(calm.lastSampleDigest, pulse.lastSampleDigest);
        assert(diff > 0.001, `Canvas did not respond to SPEAKING pulse after barge-in (diff=${diff})`);
        app.assertNoPageErrors("F22-T2-02");
      });
    },
  },

  {
    id: "F22-T2-03",
    tier: 2,
    feature: "F22",
    title: "Extreme viewport resize sequence (360x640 -> 1600x1000 -> 480x360) avoids 0x0 or IndexSizeError",
    tags: ["ui", "neural", "r4", "f22", "resize", "edge"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, {}, async ({ app }) => {
        for (const [vw, vh] of [[360, 640], [1600, 1000], [480, 360]]) {
          await app.setViewport(vw, vh, 1);
          app.assertNoPageErrors(`F22-T2-03 at ${vw}x${vh}`);

          const canvas = await app.findNeuralCanvas();
          assert(canvas.found, `Neural <canvas> missing or invisible at ${vw}x${vh}`);
          assert(
            canvas.primary.width > 0 && canvas.primary.height > 0,
            `Neural <canvas> backing dimensions collapsed to 0 at ${vw}x${vh}`
          );
          assert(
            canvas.primary.rect.right <= vw + 2 && canvas.primary.rect.bottom <= vh + 2,
            `Neural <canvas> overflows viewport ${vw}x${vh}: ${JSON.stringify(canvas.primary.rect)}`
          );
        }
      });
    },
  },

  {
    id: "F22-T2-04",
    tier: 2,
    feature: "F22",
    title: "prefers-reduced-motion: reduce keeps visualizer drawn while damping idle animation motion",
    tags: ["ui", "neural", "r4", "f22", "a11y", "edge"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, { reducedMotion: true }, async ({ browser, app }) => {
        const matches = await browser.evaluate(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
        assertEqual(matches, true, "Expected prefers-reduced-motion: reduce media query to match");

        assert((await app.getAudioListenerCount()) >= 1, "Expected 'voice-audio-level' listener >= 1");

        const idle = await app.sampleNeuralFrames(6, 50);
        assert(idle.nonBgRatio > 0.005, "Neural <canvas> must stay drawn under reduced motion");
        assert(
          idle.meanFrameDelta < 0.03,
          `Expected damped idle animation under reduced motion, got meanFrameDelta=${idle.meanFrameDelta}`
        );

        await app.emitAudioBurst({
          durationMs: 250,
          hz: 30,
          makePayload: () => ({
            source: "tts",
            rms: 0.8,
            peak: 0.9,
            bands: [0.8, 0.6, 0.4, 0.2],
            phase: "SPEAKING",
            timestampMs: Date.now(),
          }),
        });
        app.assertNoPageErrors("F22-T2-04");
      });
    },
  },

  {
    id: "F22-T2-05",
    tier: 2,
    feature: "F22",
    title: "mic vs tts source handling and phase: FAILED voice error resilience",
    tags: ["ui", "neural", "r4", "f22", "voice", "edge"],
    timeoutMs: 45_000,
    async fn(ctx) {
      await withAppBrowser(ctx, {}, async ({ app }) => {
        assert((await app.getAudioListenerCount()) >= 1, "Expected 'voice-audio-level' listener >= 1");

        await app.emitAudioLevel({
          source: "mic",
          rms: 0.65,
          peak: 0.82,
          bands: [0.6, 0.55, 0.45, 0.3],
          phase: "LISTENING",
          timestampMs: Date.now(),
        });
        await new Promise((r) => setTimeout(r, 120));

        await app.emitAudioLevel({
          source: "tts",
          rms: 0,
          peak: 0,
          bands: [0, 0, 0, 0],
          phase: "FAILED",
          timestampMs: Date.now(),
        });
        await new Promise((r) => setTimeout(r, 120));
        app.assertNoPageErrors("F22-T2-05 FAILED phase");

        const duringFailed = await app.sampleNeuralFrames(3, 35);
        assert(duringFailed.nonBgRatio > 0.005, "Canvas became blank on voice FAILED phase");

        const burst = app.emitAudioBurst({
          durationMs: 320,
          hz: 30,
          makePayload: () => ({
            source: "tts",
            rms: 0.78,
            peak: 0.92,
            bands: [0.85, 0.7, 0.55, 0.4],
            phase: "SPEAKING",
            timestampMs: Date.now(),
          }),
        });
        const recovered = await app.sampleNeuralFrames(5, 40);
        await burst;

        const diff = computeFrameDiff(duringFailed.lastSampleDigest, recovered.lastSampleDigest);
        assert(diff > 0.001, `Canvas did not react to SPEAKING after FAILED phase (diff=${diff})`);
        app.assertNoPageErrors("F22-T2-05 recovery");
      });
    },
  },
]);
