import crypto from "node:crypto";
import { assert, assertEqual } from "../../fixtures/test-contracts.mjs";

function toWireMessages(messages) {
  return (messages || []).map((m) => {
    const out = {
      role: m.role,
      content: m.content ?? null,
    };
    if (m.name !== undefined && m.name !== null) out.name = m.name;
    if (m.toolCallId !== undefined && m.toolCallId !== null) out.tool_call_id = m.toolCallId;
    if (Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      out.tool_calls = m.toolCalls.map((tc) => ({
        id: tc.id,
        type: tc.type ?? "function",
        function: {
          name: tc.function?.name,
          arguments:
            typeof tc.function?.arguments === "string"
              ? tc.function.arguments
              : JSON.stringify(tc.function?.arguments ?? {}),
        },
      }));
    }
    return out;
  });
}

function toWireTools(tools) {
  return (tools || []).map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

function parseToolArgs(raw) {
  if (typeof raw !== "string") return raw ?? {};
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function classifyHttpStatus(status, bodyText) {
  const lower = String(bodyText || "").toLowerCase();
  if (status === 400 && (lower.includes("context") || lower.includes("token limit"))) {
    return {
      code: "CONTEXT_OVERFLOW",
      message: bodyText || "Context overflow",
      status,
      retryable: false,
    };
  }
  if (status === 404 || status === 503 || status === 429) {
    return {
      code: "MODEL_UNAVAILABLE",
      message: bodyText || `HTTP ${status}`,
      status,
      retryable: status === 503 || status === 429,
    };
  }
  return {
    code: "HTTP_ERROR",
    message: bodyText || `HTTP ${status}`,
    status,
    retryable: status >= 500,
  };
}

function chatEndpointUrl(baseUrl) {
  const clean = String(baseUrl || "").replace(/\/+$/u, "");
  if (clean.endsWith("/chat/completions")) return clean;
  if (clean.endsWith("/v1")) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

export function registerMockLlmIpcBridge(tauri, options = {}) {
  const defaultBaseUrl = options.baseUrl || null;
  let storedApiKey = options.apiKey || null;
  const activeControllers = new Map();

  function buildPayload(req, stream) {
    const cfg = req.config || {};
    const payload = {
      model: cfg.model || "gravityforge-mock-agentic",
      messages: toWireMessages(req.messages),
      stream,
      temperature: req.temperature,
      top_p: req.topP,
      max_tokens: req.maxTokens,
    };
    if (Array.isArray(req.tools) && req.tools.length > 0) {
      payload.tools = toWireTools(req.tools);
      if (req.toolChoice !== undefined) {
        payload.tool_choice = req.toolChoice;
      }
    }
    if (cfg.provider !== "openai-compatible") {
      if (req.topK !== undefined) payload.top_k = req.topK;
      if (req.repetitionPenalty !== undefined) payload.repetition_penalty = req.repetitionPenalty;
    }
    return payload;
  }

  function buildHeaders() {
    const headers = { "content-type": "application/json" };
    if (storedApiKey) {
      headers.authorization = `Bearer ${storedApiKey}`;
    }
    return headers;
  }

  tauri.registerCommands({
    model_set_api_key: ({ apiKey } = {}) => {
      storedApiKey = apiKey ? String(apiKey) : null;
      return null;
    },

    model_health_check: async ({ config } = {}) => {
      const base = (config?.baseUrl || defaultBaseUrl || "").replace(/\/+$/u, "");
      const res = await fetch(`${base}/models`, { headers: buildHeaders() });
      if (!res.ok) {
        throw classifyHttpStatus(res.status, await res.text());
      }
      return null;
    },

    model_list_models: async ({ config } = {}) => {
      const base = (config?.baseUrl || defaultBaseUrl || "").replace(/\/+$/u, "");
      const res = await fetch(`${base}/models`, { headers: buildHeaders() });
      if (!res.ok) {
        throw classifyHttpStatus(res.status, await res.text());
      }
      const json = await res.json();
      return (json.data || []).map((m) => ({ id: m.id, ownedBy: m.owned_by }));
    },

    model_chat: async ({ request } = {}) => {
      const endpoint = chatEndpointUrl(request?.config?.baseUrl || defaultBaseUrl);
      const res = await fetch(endpoint, {
        method: "POST",
        headers: buildHeaders(),
        body: JSON.stringify(buildPayload(request, false)),
      });
      if (!res.ok) {
        throw classifyHttpStatus(res.status, await res.text());
      }
      const json = await res.json();
      const choice = json.choices?.[0] ?? {};
      const msg = choice.message ?? {};
      const toolCalls = (msg.tool_calls || []).map((tc) => ({
        id: tc.id,
        type: "function",
        function: {
          name: tc.function?.name,
          arguments: parseToolArgs(tc.function?.arguments),
        },
      }));
      return {
        message: {
          role: "assistant",
          content: msg.content ?? null,
          toolCalls,
        },
        usage: json.usage,
      };
    },

    model_stream_chat: async ({ request } = {}) => {
      const requestId = `req-${crypto.randomUUID()}`;
      const controller = new AbortController();
      activeControllers.set(requestId, controller);

      const endpoint = chatEndpointUrl(request?.config?.baseUrl || defaultBaseUrl);
      const payload = buildPayload(request, true);

      setTimeout(async () => {
        try {
          const res = await fetch(endpoint, {
            method: "POST",
            headers: buildHeaders(),
            body: JSON.stringify(payload),
            signal: controller.signal,
          });

          if (!res.ok) {
            const text = await res.text();
            await tauri.emit("model-stream-error", {
              requestId,
              error: classifyHttpStatus(res.status, text),
            });
            return;
          }

          const rawSse = await res.text();
          let fullContent = "";
          const toolCallMap = new Map();
          let usage;

          for (const line of rawSse.split(/\r?\n/u)) {
            if (!line.startsWith("data:")) continue;
            const dataStr = line.slice(5).trim();
            if (!dataStr || dataStr === "[DONE]") continue;
            const chunk = JSON.parse(dataStr);
            if (chunk.usage) usage = chunk.usage;
            const delta = chunk.choices?.[0]?.delta ?? {};
            if (typeof delta.content === "string" && delta.content.length > 0) {
              fullContent += delta.content;
              await tauri.emit("model-stream-delta", { requestId, content: delta.content });
            }
            if (Array.isArray(delta.tool_calls)) {
              for (const tcDelta of delta.tool_calls) {
                const idx = tcDelta.index ?? 0;
                const entry = toolCallMap.get(idx) ?? {
                  id: tcDelta.id || `call_${idx + 1}`,
                  name: "",
                  argsRaw: "",
                };
                if (tcDelta.id) entry.id = tcDelta.id;
                if (tcDelta.function?.name) entry.name += tcDelta.function.name;
                if (tcDelta.function?.arguments) entry.argsRaw += tcDelta.function.arguments;
                toolCallMap.set(idx, entry);
              }
            }
          }

          const toolCalls = [...toolCallMap.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, entry]) => {
              let parsedArgs;
              try {
                parsedArgs = parseToolArgs(entry.argsRaw);
              } catch (parseErr) {
                throw {
                  code: "MALFORMED_TOOL_CALL",
                  message: `Invalid tool arguments JSON: ${parseErr.message}`,
                  retryable: false,
                };
              }
              return {
                id: entry.id,
                type: "function",
                function: { name: entry.name, arguments: parsedArgs },
              };
            });

          await tauri.emit("model-stream-complete", {
            requestId,
            content: fullContent,
            toolCalls,
            usage,
          });
        } catch (err) {
          const modelErr =
            err?.name === "AbortError"
              ? { code: "CANCELLED", message: "Request cancelled", retryable: false }
              : err?.code
                ? err
                : { code: "STREAM_INTERRUPTED", message: err?.message ?? String(err), retryable: false };
          await tauri.emit("model-stream-error", { requestId, error: modelErr });
        } finally {
          activeControllers.delete(requestId);
        }
      }, 5);

      return requestId;
    },

    model_cancel: async ({ requestId } = {}) => {
      const controller = activeControllers.get(requestId);
      if (controller) {
        controller.abort();
        activeControllers.delete(requestId);
      }
      return null;
    },
  });
}

export function createControllableStreamBridge(tauri, handler) {
  const streams = [];
  const waiters = [];

  function notifyWaiters() {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w.predicate(streams)) {
        waiters.splice(i, 1);
        w.resolve(w.predicate(streams));
      }
    }
  }

  tauri.registerCommands({
    model_stream_chat: async ({ request } = {}) => {
      const requestId = `ctrl-${crypto.randomUUID()}`;
      const record = {
        requestId,
        request: structuredClone(request),
        messages: structuredClone(request?.messages ?? []),
        cancelled: false,
        completed: false,
        async emitComplete({ content = "", toolCalls = [], usage } = {}) {
          if (record.completed) return;
          record.completed = true;
          await tauri.emit("model-stream-complete", { requestId, content, toolCalls, usage });
        },
        async emitError(error) {
          if (record.completed) return;
          record.completed = true;
          await tauri.emit("model-stream-error", { requestId, error });
        },
      };
      streams.push(record);
      notifyWaiters();

      if (handler) {
        setTimeout(() => {
          void handler(record, streams);
        }, 5);
      }
      return requestId;
    },

    model_cancel: async ({ requestId } = {}) => {
      const found = streams.find((s) => s.requestId === requestId);
      if (found) {
        found.cancelled = true;
        await found.emitError({ code: "CANCELLED", message: "Cancelled", retryable: false });
      }
      return null;
    },
  });

  return {
    streams,
    waitForStream(predicate, timeoutMs = 5000) {
      const immediate = predicate(streams);
      if (immediate) return Promise.resolve(immediate);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for controllable stream (${timeoutMs}ms)`));
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
        });
      });
    },
  };
}

export function assertWireMessagesValid(messages, options = {}) {
  const { allowMultipleSystems = true, maxCompactionNotices = 1 } = options;
  assert(Array.isArray(messages) && messages.length > 0, "Wire messages must be non-empty array");

  const systemMessages = messages.filter((m) => m.role === "system");
  const seenSystemContent = new Set();
  let compactionCount = 0;
  for (const sys of systemMessages) {
    const text = typeof sys.content === "string" ? sys.content : JSON.stringify(sys.content);
    if (!allowMultipleSystems) {
      assert(!seenSystemContent.has(text), `Duplicate system message detected: ${text.slice(0, 80)}`);
    } else {
      assert(!seenSystemContent.has(text), `Duplicate identical system message detected: ${text.slice(0, 80)}`);
    }
    seenSystemContent.add(text);
    if (/compact|older .*removed|context overflow|summary/iu.test(text)) {
      compactionCount += 1;
    }
  }
  assert(
    compactionCount <= maxCompactionNotices,
    `Expected at most ${maxCompactionNotices} compaction notice(s), got ${compactionCount}`
  );

  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    if (msg.role === "tool") {
      throw new Error(`Orphaned role='tool' message at index ${i} (tool_call_id=${msg.tool_call_id})`);
    }
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const expectedIds = msg.tool_calls.map((tc) => tc.id);
      const seenIds = [];
      let j = i + 1;
      while (j < messages.length && messages[j].role === "tool") {
        seenIds.push(messages[j].tool_call_id);
        j += 1;
      }
      for (const expectedId of expectedIds) {
        assert(
          seenIds.includes(expectedId),
          `Assistant tool_call id '${expectedId}' at index ${i} is missing contiguous role='tool' response (got [${seenIds.join(",")}])`
        );
      }
      assertEqual(
        seenIds.length,
        expectedIds.length,
        `Mismatched contiguous tool responses after assistant at index ${i}`
      );
      i = j;
      continue;
    }
    i += 1;
  }
}

export function assertInternalMessagesValid(messages) {
  assert(Array.isArray(messages) && messages.length > 0, "Messages must be non-empty array");
  const seenSystem = new Set();
  for (const m of messages) {
    if (m.role === "system") {
      const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      assert(!seenSystem.has(text), `Duplicate identical system message in compacted context: ${text.slice(0, 80)}`);
      seenSystem.add(text);
    }
  }

  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    if (msg.role === "tool") {
      throw new Error(`Orphaned internal role='tool' message at index ${i} (toolCallId=${msg.toolCallId})`);
    }
    if (msg.role === "assistant" && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      const expectedIds = msg.toolCalls.map((tc) => tc.id);
      const seenIds = [];
      let j = i + 1;
      while (j < messages.length && messages[j].role === "tool") {
        seenIds.push(messages[j].toolCallId);
        j += 1;
      }
      for (const expectedId of expectedIds) {
        assert(
          seenIds.includes(expectedId),
          `Assistant toolCall '${expectedId}' at index ${i} missing contiguous tool response (got [${seenIds.join(",")}])`
        );
      }
      assertEqual(
        seenIds.length,
        expectedIds.length,
        `Mismatched contiguous tool responses at index ${i}`
      );
      i = j;
      continue;
    }
    i += 1;
  }
}

export function discoverPlanTools(registry) {
  const defs = registry.definitions().filter((d) => d.name.startsWith("plan."));
  assert(
    defs.length >= 1,
    `Expected ToolRegistry to expose at least one dynamic 'plan.*' tool (F5 requirement), found 0`
  );
  return defs;
}

export function buildPlanToolPayload(planTools, action) {
  const names = planTools.map((d) => d.name);

  function findTool(candidates) {
    for (const c of candidates) {
      const exact = planTools.find((d) => d.name === c);
      if (exact) return exact;
    }
    return planTools[0];
  }

  if (action.kind === "set") {
    const tool = findTool(["plan.set", "plan.create", "plan.replace", "plan.update", ...names]);
    const props = tool.parameters?.properties ?? {};
    const args = {};
    if ("steps" in props) {
      const itemProps = props.steps?.items?.properties;
      if (itemProps && typeof itemProps === "object") {
        args.steps = action.steps.map((s, idx) => {
          const item = {};
          if ("id" in itemProps) item.id = s.id ?? `step-${idx + 1}`;
          if ("title" in itemProps) item.title = s.title ?? s;
          if ("status" in itemProps) item.status = s.status ?? "PENDING";
          if ("verification" in itemProps && s.verification !== undefined) item.verification = s.verification;
          return item;
        });
      } else {
        args.steps = action.steps.map((s) => (typeof s === "string" ? s : s.title));
      }
    } else if ("plan" in props) {
      args.plan = action.steps.map((s) => (typeof s === "string" ? s : s.title));
    }
    return { name: tool.name, arguments: args };
  }

  if (action.kind === "update_step") {
    const tool = findTool(["plan.update_step", "plan.update", "plan.step", "plan.set_status", "plan.set", ...names]);
    const props = tool.parameters?.properties ?? {};
    const args = {};
    if ("stepId" in props) args.stepId = action.stepId;
    else if ("step_id" in props) args.step_id = action.stepId;
    else if ("id" in props) args.id = action.stepId;
    if ("status" in props) args.status = action.status;
    if ("title" in props && action.title !== undefined) args.title = action.title;
    if ("verification" in props && action.verification !== undefined) args.verification = action.verification;
    if ("steps" in props && action.allSteps) {
      const itemProps = props.steps?.items?.properties;
      args.steps = itemProps
        ? action.allSteps.map((s) => ({
            ...(itemProps.id ? { id: s.id } : {}),
            ...(itemProps.title ? { title: s.title } : {}),
            ...(itemProps.status ? { status: s.status } : {}),
            ...(itemProps.verification && s.verification ? { verification: s.verification } : {}),
          }))
        : action.allSteps.map((s) => s.title);
    }
    return { name: tool.name, arguments: args };
  }

  throw new Error(`Unknown plan action kind: ${action.kind}`);
}
