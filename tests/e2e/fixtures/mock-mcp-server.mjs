import http from "node:http";
import { pathToFileURL } from "node:url";

class JsonRpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeRpcSuccess(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function makeRpcError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: "2.0", id: id ?? null, error: err };
}

export function createMockMcpRouter(options = {}) {
  const defaultSlowMs = Number.isFinite(options.slowMs) ? options.slowMs : 150;
  const defaultFailMode = options.failMode === "rpc" ? "rpc" : "tool";
  const serverInfo = {
    name: options.name ?? "gravityforge-mock-mcp",
    version: options.version ?? "1.0.0",
  };

  const tools = new Map();
  const resources = new Map();
  const calls = [];

  function registerTool(definition, handler) {
    if (!definition?.name || typeof handler !== "function") {
      throw new TypeError("registerTool requires { name, description, inputSchema } and handler fn");
    }
    tools.set(definition.name, {
      definition: {
        name: definition.name,
        description: definition.description ?? "",
        inputSchema: definition.inputSchema ?? { type: "object", properties: {} },
      },
      handler,
    });
  }

  function registerResource(resource, contentProvider) {
    if (!resource?.uri) {
      throw new TypeError("registerResource requires { uri, name, mimeType }");
    }
    resources.set(resource.uri, {
      meta: {
        uri: resource.uri,
        name: resource.name ?? resource.uri,
        mimeType: resource.mimeType ?? "text/plain",
        ...(resource.description ? { description: resource.description } : {}),
      },
      contentProvider,
    });
  }

  function seedDefaults() {
    tools.clear();
    resources.clear();

    registerTool(
      {
        name: "echo_tool",
        description: "Echoes the provided message back to the caller",
        inputSchema: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false,
        },
      },
      async (args) => {
        if (!args || typeof args.message !== "string") {
          throw new JsonRpcError(-32602, "echo_tool requires string argument 'message'");
        }
        return {
          content: [{ type: "text", text: args.message }],
        };
      }
    );

    registerTool(
      {
        name: "add_numbers",
        description: "Adds two finite numbers a and b",
        inputSchema: {
          type: "object",
          properties: {
            a: { type: "number" },
            b: { type: "number" },
          },
          required: ["a", "b"],
          additionalProperties: false,
        },
      },
      async (args) => {
        if (
          !args ||
          typeof args.a !== "number" ||
          !Number.isFinite(args.a) ||
          typeof args.b !== "number" ||
          !Number.isFinite(args.b)
        ) {
          throw new JsonRpcError(-32602, "add_numbers requires finite numbers 'a' and 'b'");
        }
        const sum = args.a + args.b;
        return {
          content: [{ type: "text", text: String(sum) }],
          structuredContent: { sum },
        };
      }
    );

    registerTool(
      {
        name: "fail_tool",
        description: "Simulates either an MCP tool error result or a JSON-RPC -32603 error",
        inputSchema: {
          type: "object",
          properties: {
            reason: { type: "string" },
            mode: { type: "string", enum: ["tool", "rpc"] },
          },
          additionalProperties: false,
        },
      },
      async (args = {}) => {
        const mode = args.mode ?? defaultFailMode;
        const reason = typeof args.reason === "string" && args.reason.length > 0
          ? args.reason
          : "Simulated tool failure";
        if (mode === "rpc") {
          throw new JsonRpcError(-32603, reason);
        }
        return {
          isError: true,
          content: [{ type: "text", text: reason }],
        };
      }
    );

    registerTool(
      {
        name: "slow_tool",
        description: "Waits for delayMs milliseconds before returning completion",
        inputSchema: {
          type: "object",
          properties: {
            delayMs: { type: "number", minimum: 0 },
          },
          additionalProperties: false,
        },
      },
      async (args = {}) => {
        const delayMs = args.delayMs ?? defaultSlowMs;
        if (typeof delayMs !== "number" || !Number.isFinite(delayMs) || delayMs < 0) {
          throw new JsonRpcError(-32602, "slow_tool 'delayMs' must be a non-negative number");
        }
        await sleep(delayMs);
        return {
          content: [{ type: "text", text: `completed after ${delayMs}ms` }],
        };
      }
    );

    registerResource(
      {
        uri: "mock://readme",
        name: "Mock Readme",
        mimeType: "text/plain",
        description: "Built-in GravityForge mock MCP resource",
      },
      () => "GravityForge Mock MCP Resource"
    );
  }

  seedDefaults();

  async function dispatchSingle(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return makeRpcError(null, -32600, "Invalid Request");
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
    const id = msg.id;

    if (
      msg.jsonrpc !== "2.0" ||
      typeof msg.method !== "string" ||
      msg.method.length === 0 ||
      (hasId && id !== null && typeof id !== "string" && typeof id !== "number")
    ) {
      return makeRpcError(hasId ? id : null, -32600, "Invalid Request");
    }

    const { method, params } = msg;
    const isNotification = !hasId;

    // Notifications produce no response object
    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      calls.push({
        timestampMs: Date.now(),
        method,
        toolName: null,
        arguments: params ?? null,
        ok: true,
        notification: true,
      });
      return null;
    }

    try {
      let result;
      if (method === "initialize") {
        calls.push({
          timestampMs: Date.now(),
          method,
          toolName: null,
          arguments: params ?? null,
          ok: true,
        });
        result = {
          protocolVersion: "2024-11-05",
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo,
        };
      } else if (method === "ping") {
        calls.push({ timestampMs: Date.now(), method, toolName: null, arguments: null, ok: true });
        result = {};
      } else if (method === "tools/list") {
        calls.push({ timestampMs: Date.now(), method, toolName: null, arguments: params ?? null, ok: true });
        result = {
          tools: Array.from(tools.values(), (entry) => entry.definition),
        };
      } else if (method === "tools/call") {
        if (!params || typeof params !== "object" || typeof params.name !== "string" || !params.name) {
          throw new JsonRpcError(-32602, "tools/call requires string 'params.name'");
        }
        const entry = tools.get(params.name);
        if (!entry) {
          throw new JsonRpcError(-32602, `Unknown tool: ${params.name}`);
        }
        const toolArgs = params.arguments ?? {};
        if (typeof toolArgs !== "object" || Array.isArray(toolArgs)) {
          throw new JsonRpcError(-32602, "tools/call 'params.arguments' must be an object");
        }
        try {
          const toolResult = await entry.handler(toolArgs);
          calls.push({
            timestampMs: Date.now(),
            method,
            toolName: params.name,
            arguments: toolArgs,
            ok: !toolResult?.isError,
          });
          result = toolResult;
        } catch (err) {
          calls.push({
            timestampMs: Date.now(),
            method,
            toolName: params.name,
            arguments: toolArgs,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
          if (err instanceof JsonRpcError) throw err;
          throw new JsonRpcError(-32603, err instanceof Error ? err.message : String(err));
        }
      } else if (method === "resources/list") {
        calls.push({ timestampMs: Date.now(), method, toolName: null, arguments: params ?? null, ok: true });
        result = {
          resources: Array.from(resources.values(), (entry) => entry.meta),
        };
      } else if (method === "resources/read") {
        if (!params || typeof params !== "object" || typeof params.uri !== "string" || !params.uri) {
          throw new JsonRpcError(-32602, "resources/read requires string 'params.uri'");
        }
        const resEntry = resources.get(params.uri);
        if (!resEntry) {
          throw new JsonRpcError(-32602, `Unknown resource URI: ${params.uri}`);
        }
        const text =
          typeof resEntry.contentProvider === "function"
            ? await resEntry.contentProvider(params.uri)
            : String(resEntry.contentProvider);
        calls.push({
          timestampMs: Date.now(),
          method,
          toolName: null,
          arguments: params,
          ok: true,
        });
        result = {
          contents: [
            {
              uri: resEntry.meta.uri,
              mimeType: resEntry.meta.mimeType,
              text,
            },
          ],
        };
      } else {
        calls.push({
          timestampMs: Date.now(),
          method,
          toolName: null,
          arguments: params ?? null,
          ok: false,
          error: "Method not found",
        });
        throw new JsonRpcError(-32601, `Method not found: ${method}`);
      }

      if (isNotification) return null;
      return makeRpcSuccess(id, result);
    } catch (err) {
      if (isNotification) return null;
      if (err instanceof JsonRpcError) {
        return makeRpcError(id, err.code, err.message, err.data);
      }
      return makeRpcError(id, -32603, err instanceof Error ? err.message : "Internal error");
    }
  }

  async function handleJsonPayload(payload) {
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return { isNotificationOnly: false, response: makeRpcError(null, -32600, "Invalid Request") };
      }
      const results = [];
      for (const item of payload) {
        const res = await dispatchSingle(item);
        if (res !== null) results.push(res);
      }
      if (results.length === 0) {
        return { isNotificationOnly: true, response: null };
      }
      return { isNotificationOnly: false, response: results };
    }

    const res = await dispatchSingle(payload);
    if (res === null) {
      return { isNotificationOnly: true, response: null };
    }
    return { isNotificationOnly: false, response: res };
  }

  async function handleRawLine(line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { isNotificationOnly: false, response: makeRpcError(null, -32700, "Parse error") };
    }
    return handleJsonPayload(parsed);
  }

  return {
    registerTool,
    unregisterTool: (name) => tools.delete(name),
    registerResource,
    handleJsonPayload,
    handleRawLine,
    getCalls: () => calls.slice(),
    clearCalls: () => {
      calls.length = 0;
    },
    reset: () => {
      calls.length = 0;
      seedDefaults();
    },
  };
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function writeJson(res, statusCode, data) {
  const text = JSON.stringify(data);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

export async function startMockMcpServer(options = {}) {
  const router = createMockMcpRouter(options);
  let host = options.host ?? "127.0.0.1";
  let port = options.port ?? 0;

  const server = http.createServer((req, res) => {
    (async () => {
      const url = new URL(req.url || "/", `http://${host}:${port || 80}`);

      if (req.method === "GET" && url.pathname === "/health") {
        writeJson(res, 200, {
          status: "ok",
          server: "gravityforge-mock-mcp",
          transport: "http",
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/debug/calls") {
        writeJson(res, 200, { calls: router.getCalls() });
        return;
      }

      if (
        req.method === "POST" &&
        (url.pathname === "/mcp" || url.pathname === "/" || url.pathname === "/rpc")
      ) {
        const raw = await readRawBody(req);
        if (!raw.trim()) {
          writeJson(res, 400, makeRpcError(null, -32700, "Parse error: empty body"));
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          writeJson(res, 400, makeRpcError(null, -32700, "Parse error"));
          return;
        }
        const outcome = await router.handleJsonPayload(parsed);
        if (outcome.isNotificationOnly) {
          res.writeHead(202);
          res.end();
          return;
        }
        writeJson(res, 200, outcome.response);
        return;
      }

      writeJson(res, 404, { error: `Not found: ${req.method} ${url.pathname}` });
    })().catch((err) => {
      if (!res.headersSent) {
        writeJson(res, 500, makeRpcError(null, -32603, err instanceof Error ? err.message : String(err)));
      } else {
        res.destroy();
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      const addr = server.address();
      if (addr && typeof addr === "object") {
        host = addr.address === "::" ? "127.0.0.1" : addr.address;
        port = addr.port;
      }
      resolve();
    });
  });

  return {
    host,
    port,
    url: `http://${host}:${port}`,
    mcpUrl: `http://${host}:${port}/mcp`,
    healthUrl: `http://${host}:${port}/health`,
    registerTool: router.registerTool,
    unregisterTool: router.unregisterTool,
    registerResource: router.registerResource,
    getCalls: router.getCalls,
    clearCalls: router.clearCalls,
    reset: router.reset,
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

export const startMockMcpHttpServer = startMockMcpServer;

export function runStdioMcpServer(options = {}) {
  const router = createMockMcpRouter(options);
  let buffer = "";
  let queue = Promise.resolve();

  process.stdin.setEncoding("utf8");

  function processLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    queue = queue
      .then(async () => {
        const outcome = await router.handleRawLine(trimmed);
        if (!outcome.isNotificationOnly && outcome.response !== null) {
          process.stdout.write(`${JSON.stringify(outcome.response)}\n`);
        }
      })
      .catch((err) => {
        process.stderr.write(
          `[mock-mcp-stdio] internal error: ${err instanceof Error ? err.stack : String(err)}\n`
        );
      });
  }

  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      processLine(line);
    }
  });

  process.stdin.on("end", () => {
    if (buffer.trim().length > 0) {
      processLine(buffer);
      buffer = "";
    }
    queue.finally(() => {
      process.exit(0);
    });
  });

  return router;
}

function parseCliArgs(argv) {
  const opts = {
    stdio: false,
    http: false,
    host: "127.0.0.1",
    port: 0,
    slowMs: 150,
    failMode: "tool",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--stdio") {
      opts.stdio = true;
    } else if (arg === "--http") {
      opts.http = true;
    } else if (arg === "--port" && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if (arg === "--host" && argv[i + 1]) {
      opts.host = argv[++i];
    } else if (arg === "--slow-ms" && argv[i + 1]) {
      opts.slowMs = Number(argv[++i]);
    } else if (arg === "--fail-mode" && argv[i + 1]) {
      opts.failMode = argv[++i];
    }
  }
  if (!opts.stdio && !opts.http) {
    opts.stdio = true;
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.http) {
    const srv = await startMockMcpServer(opts);
    process.stdout.write(
      `${JSON.stringify({ url: srv.url, mcpUrl: srv.mcpUrl, port: srv.port, transport: "http" })}\n`
    );
    const shutdown = async () => {
      await srv.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } else {
    runStdioMcpServer(opts);
  }
}
