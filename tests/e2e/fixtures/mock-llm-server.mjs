import http from "node:http";
import { pathToFileURL } from "node:url";

const DEFAULT_FORBIDDEN_CLOUD_FIELDS = [
  "top_k",
  "repetition_penalty",
  "min_p",
  "typical_p",
  "tfs_z",
  "mirostat",
  "mirostat_tau",
  "mirostat_eta",
  "repeat_penalty",
  "num_ctx",
  "num_predict",
  "keep_alive",
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        resolve({ raw: "", json: {} });
        return;
      }
      try {
        resolve({ raw, json: JSON.parse(raw) });
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function writeJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function inspectImages(messages) {
  const imageUrls = [];
  if (!Array.isArray(messages)) {
    return { hasImages: false, imageUrls, imagePartCount: 0 };
  }
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "image_url") {
          const url = typeof part.image_url === "string"
            ? part.image_url
            : part.image_url?.url ?? "";
          imageUrls.push(String(url));
        } else if (part.type === "input_image") {
          const url = typeof part.image_url === "string"
            ? part.image_url
            : part.image_url?.url ?? part.url ?? "";
          imageUrls.push(String(url));
        }
      }
    }
    if (Array.isArray(msg.images)) {
      for (const img of msg.images) {
        imageUrls.push(String(img));
      }
    }
  }
  return {
    hasImages: imageUrls.length > 0,
    imageUrls,
    imagePartCount: imageUrls.length,
  };
}

function lastUserText(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "user") continue;
    if (typeof msg.content === "string") return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content
        .filter((p) => p && p.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join(" ");
    }
  }
  return "";
}

function buildDefaultToolArgs(toolDef) {
  const params = toolDef?.function?.parameters ?? toolDef?.parameters ?? {};
  const props = params?.properties ?? {};
  const result = {};

  if (toolDef?.function?.name === "square_number" || toolDef?.name === "square_number") {
    if ("value" in props) return { value: 12 };
    if ("number" in props) return { number: 12 };
    if ("n" in props) return { n: 12 };
    return { value: 12 };
  }

  for (const [key, schema] of Object.entries(props)) {
    const type = schema?.type;
    if (type === "number" || type === "integer") {
      result[key] = 1;
    } else if (type === "boolean") {
      result[key] = true;
    } else if (type === "array") {
      result[key] = [];
    } else if (type === "object") {
      result[key] = {};
    } else {
      result[key] = `mock_${key}`;
    }
  }
  return result;
}

function normalizeToolCall(call, index = 0) {
  const name = call?.function?.name ?? call?.name ?? "mock_tool";
  const rawArgs = call?.function?.arguments ?? call?.arguments ?? {};
  const argumentsStr = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs);
  return {
    id: call?.id ?? `call_mock_${index + 1}`,
    type: "function",
    function: {
      name,
      arguments: argumentsStr,
    },
  };
}

function chunkString(str, partsCount = 3) {
  if (!str) return [""];
  const size = Math.max(1, Math.ceil(str.length / partsCount));
  const out = [];
  for (let i = 0; i < str.length; i += size) {
    out.push(str.slice(i, i + size));
  }
  return out;
}

export function createMockLlmServer(options = {}) {
  const initialMode = options.mode === "non-agentic" ? "non-agentic" : "agentic";
  const initialStrictCloud = Boolean(options.strictCloud);
  const initialRequireApiKey = options.requireApiKey ?? null;
  const initialNonAgenticTextOnly = Boolean(options.nonAgenticTextOnly);
  const forbiddenCloudFields = options.forbiddenCloudFields ?? DEFAULT_FORBIDDEN_CLOUD_FIELDS;
  const defaultModels = options.models ?? [
    { id: "gravityforge-mock-agentic", owned_by: "gravityforge" },
    { id: "qwen3-8b-mock", owned_by: "ollama" },
  ];

  let mode = initialMode;
  let strictCloud = initialStrictCloud;
  let requireApiKey = initialRequireApiKey;
  let nonAgenticTextOnly = initialNonAgenticTextOnly;
  let healthState = options.health ?? { statusCode: 200, body: { status: "ok" } };
  let activeFault = null;
  let models = structuredClone(defaultModels);
  const responseQueue = [];
  const requests = [];
  const requestWaiters = new Set();
  let callCounter = 0;
  let server = null;
  let boundHost = options.host ?? "127.0.0.1";
  let boundPort = options.port ?? 0;

  function notifyWaiters() {
    for (const waiter of [...requestWaiters]) {
      if (requests.length >= waiter.count) {
        clearTimeout(waiter.timer);
        requestWaiters.delete(waiter);
        waiter.resolve(requests.slice());
      }
    }
  }

  function recordRequest(entry) {
    requests.push(entry);
    notifyWaiters();
  }

  function checkAuth(req) {
    if (!requireApiKey) return { ok: true, authPresent: Boolean(req.headers.authorization) };
    const auth = req.headers.authorization || "";
    const expected = `Bearer ${requireApiKey}`;
    if (auth !== expected) {
      return { ok: false, authPresent: Boolean(auth) };
    }
    return { ok: true, authPresent: true };
  }

  function takeMatchingSpec(entry, body) {
    for (let i = 0; i < responseQueue.length; i += 1) {
      const spec = responseQueue[i];
      const matches = typeof spec.match === "function" ? spec.match(entry, body) : true;
      if (!matches) continue;
      if (spec.retryAfterOnce && !spec._retried) {
        spec._retried = true;
        return {
          status: spec.faultStatus ?? (spec.status && spec.status >= 400 ? spec.status : 503),
          errorMessage: spec.errorMessage ?? "Transient simulated failure (retry once)",
          delayMs: spec.delayMs ?? 0,
        };
      }
      responseQueue.splice(i, 1);
      if (spec.retryAfterOnce && spec._retried) {
        return {
          ...spec,
          status: spec.recoveryStatus ?? (spec.status && spec.status < 400 ? spec.status : 200),
        };
      }
      return spec;
    }
    return null;
  }

  function buildCompletionResult(body, entry, spec) {
    const requestedModel = body.model || models[0]?.id || "gravityforge-mock";
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const toolChoice = body.tool_choice;
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const lastMsg = messages[messages.length - 1];

    if (spec) {
      const toolCalls = Array.isArray(spec.toolCalls)
        ? spec.toolCalls.map((tc, i) => normalizeToolCall(tc, i))
        : [];
      const content = spec.content !== undefined
        ? spec.content
        : toolCalls.length > 0
          ? null
          : "Mock scripted response";
      return {
        model: spec.model ?? requestedModel,
        content,
        toolCalls,
        usage: spec.usage ?? { prompt_tokens: 18, completion_tokens: 12, total_tokens: 30 },
        malformedToolCall: Boolean(spec.malformedToolCall),
        streamChunks: spec.streamChunks,
        truncateStreamAfter: spec.truncateStreamAfter,
        finishReason: spec.finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop"),
        bodyOverride: spec.body,
      };
    }

    if (mode === "non-agentic") {
      const imageNote = entry.hasImages ? ` [seen ${entry.imagePartCount} image(s)]` : "";
      const promptSnippet = lastUserText(messages).slice(0, 60);
      return {
        model: requestedModel,
        content: `Mock non-agentic response${imageNote}: ${promptSnippet || "ok"}`.trim(),
        toolCalls: [],
        usage: { prompt_tokens: 16, completion_tokens: 10, total_tokens: 26 },
        finishReason: "stop",
      };
    }

    // Agentic mode
    const shouldCallTool =
      tools.length > 0 &&
      toolChoice !== "none" &&
      (toolChoice === "required" ||
        (typeof toolChoice === "object" && toolChoice?.type === "function") ||
        lastMsg?.role !== "tool");

    if (shouldCallTool) {
      let chosenTool = tools[0];
      if (typeof toolChoice === "object" && toolChoice?.function?.name) {
        chosenTool =
          tools.find((t) => (t?.function?.name ?? t?.name) === toolChoice.function.name) ??
          tools[0];
      }
      callCounter += 1;
      const toolName = chosenTool?.function?.name ?? chosenTool?.name ?? "mock_tool";
      const args = buildDefaultToolArgs(chosenTool);
      const tc = {
        id: `call_mock_${callCounter}`,
        type: "function",
        function: {
          name: toolName,
          arguments: JSON.stringify(args),
        },
      };
      return {
        model: requestedModel,
        content: null,
        toolCalls: [tc],
        usage: { prompt_tokens: 24, completion_tokens: 14, total_tokens: 38 },
        finishReason: "tool_calls",
      };
    }

    const imageNote = entry.hasImages ? ` [seen ${entry.imagePartCount} image(s)]` : "";
    const toolAck = lastMsg?.role === "tool" ? " [tool result processed]" : "";
    const promptSnippet = lastUserText(messages).slice(0, 60);
    return {
      model: requestedModel,
      content: `Mock agentic response${imageNote}${toolAck}: ${promptSnippet || "ok"}`.trim(),
      toolCalls: [],
      usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 },
      finishReason: "stop",
    };
  }

  async function sendOpenAiSse(res, result) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    const frames = [];
    const baseId = `chatcmpl-mock-${Date.now()}`;

    if (Array.isArray(result.streamChunks)) {
      for (const chunk of result.streamChunks) {
        frames.push(`data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`);
      }
    } else if (result.malformedToolCall) {
      frames.push(
        `data: ${JSON.stringify({
          id: baseId,
          object: "chat.completion.chunk",
          model: result.model,
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{
                index: 0,
                id: "call_malformed_1",
                type: "function",
                function: { name: "broken_tool", arguments: "{invalid-json" },
              }],
            },
            finish_reason: null,
          }],
        })}\n\n`
      );
      frames.push(
        `data: ${JSON.stringify({
          id: baseId,
          object: "chat.completion.chunk",
          model: result.model,
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        })}\n\n`
      );
    } else {
      if (result.content) {
        const parts = chunkString(result.content, 3);
        for (let i = 0; i < parts.length; i += 1) {
          frames.push(
            `data: ${JSON.stringify({
              id: baseId,
              object: "chat.completion.chunk",
              model: result.model,
              choices: [{
                index: 0,
                delta: i === 0 ? { role: "assistant", content: parts[i] } : { content: parts[i] },
                finish_reason: null,
              }],
            })}\n\n`
          );
        }
      }

      if (result.toolCalls && result.toolCalls.length > 0) {
        for (let idx = 0; idx < result.toolCalls.length; idx += 1) {
          const tc = result.toolCalls[idx];
          frames.push(
            `data: ${JSON.stringify({
              id: baseId,
              object: "chat.completion.chunk",
              model: result.model,
              choices: [{
                index: 0,
                delta: {
                  role: idx === 0 ? "assistant" : undefined,
                  tool_calls: [{
                    index: idx,
                    id: tc.id,
                    type: "function",
                    function: { name: tc.function.name, arguments: "" },
                  }],
                },
                finish_reason: null,
              }],
            })}\n\n`
          );
          const argChunks = chunkString(tc.function.arguments, 2);
          for (const slice of argChunks) {
            frames.push(
              `data: ${JSON.stringify({
                id: baseId,
                object: "chat.completion.chunk",
                model: result.model,
                choices: [{
                  index: 0,
                  delta: {
                    tool_calls: [{
                      index: idx,
                      function: { arguments: slice },
                    }],
                  },
                  finish_reason: null,
                }],
              })}\n\n`
            );
          }
        }
      }

      frames.push(
        `data: ${JSON.stringify({
          id: baseId,
          object: "chat.completion.chunk",
          model: result.model,
          choices: [{ index: 0, delta: {}, finish_reason: result.finishReason }],
        })}\n\n`
      );

      if (result.usage) {
        frames.push(
          `data: ${JSON.stringify({
            id: baseId,
            object: "chat.completion.chunk",
            model: result.model,
            choices: [],
            usage: result.usage,
          })}\n\n`
        );
      }
    }

    const limit = typeof result.truncateStreamAfter === "number"
      ? Math.min(result.truncateStreamAfter, frames.length)
      : frames.length;

    for (let i = 0; i < limit; i += 1) {
      res.write(frames[i]);
      await sleep(2);
    }

    if (typeof result.truncateStreamAfter === "number") {
      res.destroy();
      return;
    }

    res.write("data: [DONE]\n\n");
    res.end();
  }

  async function sendOllamaNdjson(res, result) {
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-cache",
    });

    if (result.toolCalls && result.toolCalls.length > 0) {
      res.write(
        `${JSON.stringify({
          model: result.model,
          created_at: new Date().toISOString(),
          message: {
            role: "assistant",
            content: "",
            tool_calls: result.toolCalls.map((tc) => ({
              function: {
                name: tc.function.name,
                arguments: JSON.parse(tc.function.arguments),
              },
            })),
          },
          done: false,
        })}\n`
      );
    } else if (result.content) {
      for (const part of chunkString(result.content, 3)) {
        res.write(
          `${JSON.stringify({
            model: result.model,
            created_at: new Date().toISOString(),
            message: { role: "assistant", content: part },
            done: false,
          })}\n`
        );
        await sleep(2);
      }
    }

    res.write(
      `${JSON.stringify({
        model: result.model,
        created_at: new Date().toISOString(),
        message: { role: "assistant", content: "" },
        done: true,
        done_reason: "stop",
        prompt_eval_count: result.usage?.prompt_tokens ?? 16,
        eval_count: result.usage?.completion_tokens ?? 10,
      })}\n`
    );
    res.end();
  }

  async function handleRequest(req, res) {
    const parsedUrl = new URL(req.url || "/", `http://${boundHost}:${boundPort || 80}`);
    const pathname = parsedUrl.pathname;

    if (req.method === "GET" && pathname === "/health") {
      writeJson(res, healthState.statusCode, healthState.body);
      return;
    }

    if (req.method === "GET" && pathname === "/props") {
      writeJson(res, 200, {
        default_generation_settings: { n_ctx: 32768 },
        total_slots: 4,
        modalities: { vision: true },
      });
      return;
    }

    if (req.method === "GET" && (pathname === "/v1/models" || pathname === "/models")) {
      const auth = checkAuth(req);
      if (!auth.ok) {
        writeJson(res, 401, { error: { message: "Invalid API key" } });
        return;
      }
      writeJson(res, 200, {
        object: "list",
        data: models.map((m) => ({
          id: m.id,
          object: "model",
          owned_by: m.owned_by ?? "gravityforge-mock",
        })),
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/tags") {
      writeJson(res, 200, {
        models: models.map((m) => ({
          name: m.id,
          model: m.id,
          modified_at: "2026-11-27T00:00:00Z",
          size: 4096,
          details: { family: "qwen3", parameter_size: "8B" },
        })),
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/show") {
      let body = {};
      try {
        ({ json: body } = await readJsonBody(req));
      } catch {
        writeJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      recordRequest({
        timestampMs: Date.now(),
        method: req.method,
        path: pathname,
        headers: { ...req.headers },
        body,
        model: body.model ?? body.name ?? null,
        stream: false,
        hasTools: false,
        toolChoice: null,
        hasImages: false,
        imageUrls: [],
        imagePartCount: 0,
        forbiddenFieldsDetected: [],
        authPresent: Boolean(req.headers.authorization),
      });
      writeJson(res, 200, {
        modelfile: "# Mock Modelfile",
        parameters: "temperature 0.7",
        template: "{{ .Prompt }}",
        details: { family: "qwen3", parameter_size: "8B" },
        capabilities: mode === "agentic" ? ["completion", "tools", "vision"] : ["completion"],
      });
      return;
    }

    const isOpenAiChat =
      req.method === "POST" &&
      (pathname === "/v1/chat/completions" || pathname === "/chat/completions");
    const isOllamaChat = req.method === "POST" && pathname === "/api/chat";

    if (!isOpenAiChat && !isOllamaChat) {
      writeJson(res, 404, { error: { message: `Route not found: ${req.method} ${pathname}` } });
      return;
    }

    let parsed;
    try {
      parsed = await readJsonBody(req);
    } catch {
      writeJson(res, 400, { error: { message: "Invalid JSON request body" } });
      return;
    }
    const body = parsed.json || {};
    const imageInfo = inspectImages(body.messages);
    const forbiddenFieldsDetected = forbiddenCloudFields.filter((f) =>
      Object.prototype.hasOwnProperty.call(body, f) && body[f] !== undefined && body[f] !== null
    );
    const auth = checkAuth(req);

    const entry = {
      timestampMs: Date.now(),
      method: req.method,
      path: pathname,
      headers: { ...req.headers },
      body,
      model: body.model ?? null,
      stream: Boolean(body.stream),
      hasTools: Array.isArray(body.tools) && body.tools.length > 0,
      toolChoice: body.tool_choice ?? null,
      hasImages: imageInfo.hasImages,
      imageUrls: imageInfo.imageUrls,
      imagePartCount: imageInfo.imagePartCount,
      forbiddenFieldsDetected,
      authPresent: auth.authPresent,
    };
    recordRequest(entry);

    if (isOpenAiChat && !auth.ok) {
      writeJson(res, 401, { error: { message: "Invalid API key" } });
      return;
    }

    if (strictCloud && forbiddenFieldsDetected.length > 0) {
      writeJson(res, 400, {
        error: {
          message: `Unsupported parameter(s) for strict cloud endpoint: ${forbiddenFieldsDetected.join(", ")}`,
          type: "invalid_request_error",
          code: "unsupported_parameter",
          forbiddenFields: forbiddenFieldsDetected,
        },
      });
      return;
    }

    if (activeFault) {
      const fault = activeFault;
      if (fault.retryAfterOnce) {
        activeFault = null;
      }
      if (fault.delayMs) {
        await sleep(fault.delayMs);
      }
      writeJson(res, fault.status ?? 503, fault.body ?? {
        error: { message: fault.message ?? "Injected mock server fault" },
      });
      return;
    }

    const spec = takeMatchingSpec(entry, body);
    if (spec?.delayMs) {
      await sleep(spec.delayMs);
    }

    if (spec?.contextOverflow) {
      writeJson(res, 400, {
        error: { message: "Maximum context length exceeded: token limit reached" },
      });
      return;
    }

    if (spec?.status && spec.status >= 400) {
      writeJson(res, spec.status, spec.body ?? {
        error: { message: spec.errorMessage ?? `Mock error HTTP ${spec.status}` },
      }, spec.headers);
      return;
    }

    if (
      !spec &&
      mode === "non-agentic" &&
      !nonAgenticTextOnly &&
      (body.tool_choice === "required" ||
        (typeof body.tool_choice === "object" && body.tool_choice?.type === "function"))
    ) {
      writeJson(res, 400, {
        error: {
          message: "Model does not support tool calling (tool_choice=required rejected in non-agentic mode)",
        },
      });
      return;
    }

    const result = buildCompletionResult(body, entry, spec);

    if (isOllamaChat) {
      if (body.stream === true) {
        await sendOllamaNdjson(res, result);
        return;
      }
      writeJson(res, 200, result.bodyOverride ?? {
        model: result.model,
        created_at: new Date().toISOString(),
        message: {
          role: "assistant",
          content: result.content ?? "",
          ...(result.toolCalls?.length
            ? {
                tool_calls: result.toolCalls.map((tc) => ({
                  function: {
                    name: tc.function.name,
                    arguments: JSON.parse(tc.function.arguments),
                  },
                })),
              }
            : {}),
        },
        done: true,
        done_reason: "stop",
        prompt_eval_count: result.usage?.prompt_tokens ?? 16,
        eval_count: result.usage?.completion_tokens ?? 10,
      });
      return;
    }

    // OpenAI-compatible chat completions
    if (body.stream === true) {
      await sendOpenAiSse(res, result);
      return;
    }

    if (result.malformedToolCall) {
      writeJson(res, 200, {
        id: `chatcmpl-mock-${Date.now()}`,
        object: "chat.completion",
        model: result.model,
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{
              id: "call_malformed_1",
              type: "function",
              function: { name: "broken_tool", arguments: "{invalid-json" },
            }],
          },
          finish_reason: "tool_calls",
        }],
        usage: result.usage,
      });
      return;
    }

    const messagePayload = {
      role: "assistant",
      content: result.content,
    };
    if (result.toolCalls && result.toolCalls.length > 0) {
      messagePayload.tool_calls = result.toolCalls;
    }

    writeJson(
      res,
      spec?.status ?? 200,
      result.bodyOverride ?? {
        id: `chatcmpl-mock-${Date.now()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: result.model,
        choices: [{
          index: 0,
          message: messagePayload,
          finish_reason: result.finishReason,
        }],
        usage: result.usage,
      },
      spec?.headers
    );
  }

  const handle = {
    get host() {
      return boundHost;
    },
    get port() {
      return boundPort;
    },
    get url() {
      return `http://${boundHost}:${boundPort}`;
    },
    get baseUrlV1() {
      return `http://${boundHost}:${boundPort}/v1`;
    },
    get v1Url() {
      return `http://${boundHost}:${boundPort}/v1`;
    },
    async start() {
      if (server) return handle;
      server = http.createServer((req, res) => {
        handleRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            writeJson(res, 500, {
              error: { message: err instanceof Error ? err.message : String(err) },
            });
          } else {
            res.destroy();
          }
        });
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(boundPort, boundHost, () => {
          server.removeListener("error", reject);
          const addr = server.address();
          if (addr && typeof addr === "object") {
            boundHost = addr.address === "::" ? "127.0.0.1" : addr.address;
            boundPort = addr.port;
          }
          resolve();
        });
      });
      return handle;
    },
    async close() {
      for (const waiter of [...requestWaiters]) {
        clearTimeout(waiter.timer);
        requestWaiters.delete(waiter);
        waiter.reject(new Error("Mock LLM server closed while waiting for requests"));
      }
      if (!server) return;
      const srv = server;
      server = null;
      await new Promise((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections?.();
      });
    },
    reset() {
      mode = initialMode;
      strictCloud = initialStrictCloud;
      requireApiKey = initialRequireApiKey;
      nonAgenticTextOnly = initialNonAgenticTextOnly;
      healthState = options.health ?? { statusCode: 200, body: { status: "ok" } };
      activeFault = null;
      models = structuredClone(defaultModels);
      responseQueue.length = 0;
      requests.length = 0;
      callCounter = 0;
    },
    setMode(nextMode) {
      if (nextMode !== "agentic" && nextMode !== "non-agentic") {
        throw new TypeError(`Invalid mock LLM mode: ${String(nextMode)}`);
      }
      mode = nextMode;
    },
    setStrictCloud(enabled) {
      strictCloud = Boolean(enabled);
    },
    setRequireApiKey(key) {
      requireApiKey = key ?? null;
    },
    setModels(nextModels) {
      models = structuredClone(nextModels);
    },
    setHealth(statusCode, body = { status: statusCode >= 200 && statusCode < 300 ? "ok" : "loading" }) {
      healthState = { statusCode, body };
    },
    setFault(fault) {
      activeFault = fault ?? null;
    },
    enqueue(...specs) {
      for (const spec of specs) {
        responseQueue.push({ ...spec });
      }
    },
    getRequests() {
      return requests.slice();
    },
    clearRequests() {
      requests.length = 0;
    },
    waitForRequests(count, timeoutMs = 5000) {
      if (requests.length >= count) {
        return Promise.resolve(requests.slice());
      }
      return new Promise((resolve, reject) => {
        const waiter = { count, resolve, reject, timer: null };
        waiter.timer = setTimeout(() => {
          requestWaiters.delete(waiter);
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for ${count} LLM request(s); got ${requests.length}`
            )
          );
        }, timeoutMs);
        requestWaiters.add(waiter);
      });
    },
  };

  return handle;
}

export async function startMockLlmServer(options = {}) {
  const srv = createMockLlmServer(options);
  return srv.start();
}

function parseCliArgs(argv) {
  const opts = {
    host: "127.0.0.1",
    port: 0,
    mode: "agentic",
    strictCloud: false,
    requireApiKey: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--port" && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if (arg === "--host" && argv[i + 1]) {
      opts.host = argv[++i];
    } else if (arg === "--mode" && argv[i + 1]) {
      opts.mode = argv[++i];
    } else if (arg === "--strict-cloud") {
      opts.strictCloud = true;
    } else if (arg === "--api-key" && argv[i + 1]) {
      opts.requireApiKey = argv[++i];
    }
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseCliArgs(process.argv.slice(2));
  const srv = await startMockLlmServer(opts);
  process.stdout.write(
    `${JSON.stringify({ url: srv.url, baseUrlV1: srv.baseUrlV1, port: srv.port, mode: opts.mode })}\n`
  );
  const shutdown = async () => {
    await srv.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
