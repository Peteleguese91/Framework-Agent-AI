export function createSandboxWorkspaceInfo(sb, name = "e2e-sandbox") {
  return {
    name,
    root: sb.root,
    projectInfo: {
      name,
      projectTypes: ["typescript"],
      languages: ["TypeScript"],
      detectedFrameworks: [],
      packageManager: "npm",
      hasGit: sb.exists(".git"),
      mainConfigFiles: [],
    },
    projectMap: {
      mainDirectories: ["src"],
      configFiles: [],
      filesByExtension: {},
      entryPoints: [],
      hasTests: false,
      totalFiles: 0,
      truncated: false,
    },
  };
}

export function createEventRecorder() {
  const events = [];
  const tasks = [];
  return {
    events,
    tasks,
    onEvent(event, task) {
      events.push(event);
      if (task) tasks.push(task);
    },
    onTask(task) {
      tasks.push(task);
    },
  };
}

function serializeOutgoingMessage(msg) {
  const out = {
    role: msg.role,
    content: msg.content ?? null,
  };
  if (msg.name) out.name = msg.name;
  if (msg.toolCallId) out.tool_call_id = msg.toolCallId;
  if (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
    out.tool_calls = msg.toolCalls.map((tc) => ({
      id: tc.id,
      type: "function",
      function: {
        name: tc.function.name,
        arguments:
          typeof tc.function.arguments === "string"
            ? tc.function.arguments
            : JSON.stringify(tc.function.arguments ?? {}),
      },
    }));
  }
  return out;
}

function serializeToolDef(def) {
  return {
    type: "function",
    function: {
      name: def.name,
      description: def.description,
      parameters: def.parameters ?? { type: "object", properties: {} },
    },
  };
}

export function createMockLlmTurnRunner(baseUrlV1, options = {}) {
  const {
    model = "gravityforge-mock-agentic",
    apiKey,
    toolChoice = "auto",
  } = options;

  let activeController = null;
  const normalizedBase = baseUrlV1.replace(/\/+$/, "");
  const endpoint = normalizedBase.endsWith("/chat/completions")
    ? normalizedBase
    : normalizedBase.endsWith("/v1")
      ? `${normalizedBase}/chat/completions`
      : `${normalizedBase}/v1/chat/completions`;

  return {
    async run(messages, tools = []) {
      activeController = new AbortController();
      const headers = { "content-type": "application/json" };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;

      const payload = {
        model,
        stream: false,
        messages: messages.map(serializeOutgoingMessage),
      };
      if (Array.isArray(tools) && tools.length > 0) {
        payload.tools = tools.map(serializeToolDef);
        payload.tool_choice = toolChoice;
      }

      let res;
      try {
        res = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: activeController.signal,
        });
      } catch (err) {
        if (err && err.name === "AbortError") {
          throw { code: "CANCELLED", message: "Request cancelled", retryable: false };
        }
        throw {
          code: "CONNECTION_FAILED",
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
        };
      } finally {
        activeController = null;
      }

      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }

      if (!res.ok) {
        const errMsg = json?.error?.message || text || `HTTP ${res.status}`;
        const isOverflow = res.status === 400 && /context|token limit|maximum context/i.test(errMsg);
        throw {
          code: isOverflow ? "CONTEXT_OVERFLOW" : "HTTP_ERROR",
          message: errMsg,
          status: res.status,
          retryable: res.status >= 500,
        };
      }

      const choice = json?.choices?.[0];
      const msg = choice?.message ?? {};
      const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      const toolCalls = rawCalls.map((tc, i) => {
        let parsedArgs = tc.function?.arguments ?? {};
        if (typeof parsedArgs === "string") {
          try {
            parsedArgs = JSON.parse(parsedArgs);
          } catch {
            // Leave raw string so ToolRegistry validation surfaces malformed JSON
          }
        }
        return {
          id: tc.id ?? `call_${Date.now()}_${i}`,
          type: "function",
          function: {
            name: tc.function?.name ?? "",
            arguments: parsedArgs,
          },
        };
      });

      return {
        message: {
          role: "assistant",
          content: msg.content ?? null,
          toolCalls,
        },
        toolCalls,
      };
    },

    async cancel() {
      if (activeController) {
        activeController.abort();
        activeController = null;
      }
    },
  };
}
