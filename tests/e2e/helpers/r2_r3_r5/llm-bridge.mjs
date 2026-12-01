export const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAE0lEQVR4nGP4z8DwHwwZGP6DAQBJyAn3FGMynQAAAABJRU5ErkJggg==";

export const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

/**
 * Create SQLite-backed Tauri db_* command handlers matching src-tauri/src/db/mod.rs
 * for provider_profiles and settings persistence tests.
 */
export function createSqliteDbCommands(sqliteDb) {
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS provider_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      provider TEXT NOT NULL,
      base_url TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      config_json TEXT NOT NULL DEFAULT '{}',
      capabilities_json TEXT NOT NULL DEFAULT '{}',
      encrypted_or_local_key TEXT,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  function normalizeNonEmpty(value) {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  return {
    getProfileApiKey(profileId) {
      if (!profileId) return null;
      const row = sqliteDb.get(
        "SELECT encrypted_or_local_key FROM provider_profiles WHERE id = ?",
        String(profileId)
      );
      return normalizeNonEmpty(row?.encrypted_or_local_key ?? null);
    },
    commands: {
      db_save_provider_profile(args) {
        const profile = args?.profile ?? {};
        if (!profile.id || !String(profile.id).trim()) {
          throw new Error("Provider profile id cannot be empty");
        }
        const now = Date.now();
        if (profile.isDefault) {
          sqliteDb.run("UPDATE provider_profiles SET is_default = 0");
        }
        sqliteDb.run(
          `INSERT INTO provider_profiles (
            id, name, provider, base_url, model, config_json, capabilities_json,
            encrypted_or_local_key, is_default, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            provider = excluded.provider,
            base_url = excluded.base_url,
            model = excluded.model,
            config_json = excluded.config_json,
            capabilities_json = excluded.capabilities_json,
            is_default = excluded.is_default,
            updated_at = excluded.updated_at`,
          String(profile.id),
          String(profile.name ?? ""),
          String(profile.provider ?? ""),
          String(profile.baseUrl ?? ""),
          String(profile.model ?? ""),
          JSON.stringify(profile.config ?? {}),
          JSON.stringify(profile.capabilities ?? {}),
          profile.isDefault ? 1 : 0,
          now,
          now
        );
        return null;
      },
      db_list_provider_profiles() {
        const rows = sqliteDb.all(
          `SELECT id, name, provider, base_url, model, config_json, capabilities_json,
                  is_default,
                  (encrypted_or_local_key IS NOT NULL AND encrypted_or_local_key != '') AS has_api_key,
                  created_at, updated_at
           FROM provider_profiles
           ORDER BY is_default DESC, updated_at DESC, rowid ASC`
        );
        return rows.map((row) => ({
          id: row.id,
          name: row.name,
          provider: row.provider,
          baseUrl: row.base_url,
          model: row.model,
          config: JSON.parse(row.config_json || "{}"),
          capabilities: JSON.parse(row.capabilities_json || "{}"),
          isDefault: Boolean(row.is_default),
          hasApiKey: Boolean(row.has_api_key),
          createdAt: Number(row.created_at),
          updatedAt: Number(row.updated_at),
        }));
      },
      db_set_provider_api_key(args) {
        const profileId = String(args?.profileId ?? "");
        const cleaned = normalizeNonEmpty(args?.apiKey ?? null);
        const now = Date.now();
        const info = sqliteDb.run(
          "UPDATE provider_profiles SET encrypted_or_local_key = ?, updated_at = ? WHERE id = ?",
          cleaned,
          now,
          profileId
        );
        if (!info || info.changes === 0) {
          throw new Error(`Provider profile not found: ${profileId}`);
        }
        return null;
      },
      db_has_provider_api_key(args) {
        const profileId = String(args?.profileId ?? "");
        const row = sqliteDb.get(
          "SELECT (encrypted_or_local_key IS NOT NULL AND encrypted_or_local_key != '') AS has_key FROM provider_profiles WHERE id = ?",
          profileId
        );
        return Boolean(row?.has_key);
      },
      db_get_setting(args) {
        const key = String(args?.key ?? "");
        const row = sqliteDb.get("SELECT value_json FROM settings WHERE key = ?", key);
        return row ? JSON.parse(row.value_json) : null;
      },
      db_set_setting(args) {
        const key = String(args?.key ?? "");
        const valueJson = JSON.stringify(args?.value ?? null);
        sqliteDb.run(
          `INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          key,
          valueJson,
          Date.now()
        );
        return null;
      },
    },
  };
}

function makeModelError(code, message, status = null, retryable = false) {
  return { code, message, status, retryable };
}

function classifyHttpStatus(status, bodyText) {
  const lower = String(bodyText || "").toLowerCase();
  let code = "HTTP_ERROR";
  if (status === 404 && lower.includes("model")) {
    code = "MODEL_UNAVAILABLE";
  } else if (status === 400 && (lower.includes("context") || lower.includes("token limit"))) {
    code = "CONTEXT_OVERFLOW";
  }
  let message = `Provider returned HTTP ${status}`;
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed?.error?.message) {
      message = String(parsed.error.message);
    } else if (typeof parsed?.error === "string") {
      message = parsed.error;
    }
  } catch {
    if (bodyText) message = String(bodyText).slice(0, 300);
  }
  const retryable = status === 429 || status >= 500;
  return makeModelError(code, message, status, retryable);
}

function joinUrl(baseUrl, suffix) {
  const base = String(baseUrl).replace(/\/+$/, "");
  const cleanSuffix = String(suffix).replace(/^\/+/, "");
  return `${base}/${cleanSuffix}`;
}

function mapOutgoingMessages(messages) {
  return (messages || []).map((msg) => {
    const out = {
      role: msg.role,
      content: msg.content,
    };
    if (msg.name) out.name = msg.name;
    if (msg.toolCallId) out.tool_call_id = msg.toolCallId;
    if (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      out.tool_calls = msg.toolCalls.map((tc) => ({
        id: tc.id,
        type: tc.type || "function",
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

function parseIncomingToolCalls(rawToolCalls) {
  if (!Array.isArray(rawToolCalls)) return [];
  return rawToolCalls.map((tc, idx) => {
    const rawArgs = tc?.function?.arguments;
    let parsedArgs = rawArgs;
    if (typeof rawArgs === "string") {
      try {
        parsedArgs = rawArgs.trim() ? JSON.parse(rawArgs) : {};
      } catch (err) {
        throw makeModelError(
          "MALFORMED_TOOL_CALL",
          `Malformed tool call JSON arguments: ${err instanceof Error ? err.message : String(err)}`,
          null,
          false
        );
      }
    }
    return {
      id: tc?.id || `call_${idx + 1}`,
      type: "function",
      function: {
        name: tc?.function?.name || "",
        arguments: parsedArgs ?? {},
      },
    };
  });
}

/**
 * Create a faithful Tauri model_* IPC bridge targeting mock-llm-server.
 * IMPORTANT: Never silently strips top_k / repetition_penalty so tests genuinely verify
 * whether gravityforge's own TS or Rust code handles provider-safe serialization.
 */
export function createMockLlmTauriBridge(options) {
  const {
    baseUrl,
    tauri,
    apiKey: fixedApiKey = null,
    dbCommands = null,
  } = options;

  let storedApiKey = fixedApiKey;
  let nextReqId = 1;
  const activeControllers = new Map();

  function resolveUrl(config) {
    return (config && config.baseUrl) || baseUrl;
  }

  function resolveAuthHeader(config) {
    const profileKey =
      config?.profileId && dbCommands ? dbCommands.getProfileApiKey(config.profileId) : null;
    const key = fixedApiKey || profileKey || storedApiKey;
    return key ? { authorization: `Bearer ${key}` } : {};
  }

  function buildChatPayload(req, stream) {
    const payload = {
      model: req.config?.model || "qwen3-8b-mock",
      messages: mapOutgoingMessages(req.messages),
      stream,
      temperature: req.temperature,
      top_p: req.topP,
      max_tokens: req.maxTokens,
    };
    if (req.topK !== undefined && req.topK !== null) {
      payload.top_k = req.topK;
    }
    if (req.repetitionPenalty !== undefined && req.repetitionPenalty !== null) {
      payload.repetition_penalty = req.repetitionPenalty;
    }
    if (Array.isArray(req.tools) && req.tools.length > 0) {
      payload.tools = req.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
      if (req.toolChoice !== undefined) {
        payload.tool_choice = req.toolChoice;
      }
    }
    return payload;
  }

  async function doFetchWithRetry(url, init, retryOnce, signal) {
    let attempt = 0;
    while (true) {
      let res;
      try {
        res = await fetch(url, { ...init, signal });
      } catch (err) {
        if (err?.name === "AbortError") {
          throw makeModelError("CANCELLED", "Request cancelled", null, false);
        }
        if (retryOnce && attempt === 0) {
          attempt += 1;
          continue;
        }
        throw makeModelError(
          "CONNECTION_FAILED",
          err instanceof Error ? err.message : String(err),
          null,
          true
        );
      }

      if (res.ok) return res;
      const bodyText = await res.text();
      const errObj = classifyHttpStatus(res.status, bodyText);
      if (retryOnce && attempt === 0 && errObj.retryable) {
        attempt += 1;
        continue;
      }
      throw errObj;
    }
  }

  const commands = {
    model_set_api_key(args) {
      storedApiKey = args?.apiKey ? String(args.apiKey).trim() || null : null;
      return null;
    },
    async model_list_models(args) {
      const cfg = args?.config ?? {};
      const targetBase = resolveUrl(cfg);
      const headers = resolveAuthHeader(cfg);
      const res = await doFetchWithRetry(
        joinUrl(targetBase, "models"),
        { method: "GET", headers },
        Boolean(cfg.retryOnce)
      );
      const data = await res.json();
      const list = Array.isArray(data?.data) ? data.data : [];
      return list.map((item) => ({
        id: item.id,
        ownedBy: item.owned_by,
      }));
    },
    async model_health_check(args) {
      const cfg = args?.config ?? {};
      const targetBase = resolveUrl(cfg);
      const headers = resolveAuthHeader(cfg);
      await doFetchWithRetry(
        joinUrl(targetBase, "models"),
        { method: "GET", headers },
        Boolean(cfg.retryOnce)
      );
      return null;
    },
    async model_chat(args) {
      const req = args?.request ?? {};
      const cfg = req.config ?? {};
      const targetBase = resolveUrl(cfg);
      const headers = {
        "content-type": "application/json",
        ...resolveAuthHeader(cfg),
      };
      const payload = buildChatPayload(req, false);
      const res = await doFetchWithRetry(
        joinUrl(targetBase, "chat/completions"),
        { method: "POST", headers, body: JSON.stringify(payload) },
        Boolean(cfg.retryOnce)
      );
      const json = await res.json();
      const msg = json?.choices?.[0]?.message ?? {};
      return {
        message: {
          role: msg.role || "assistant",
          content: msg.content ?? null,
          toolCalls: parseIncomingToolCalls(msg.tool_calls),
        },
        usage: json.usage,
      };
    },
    async model_stream_chat(args) {
      const req = args?.request ?? {};
      const cfg = req.config ?? {};
      const targetBase = resolveUrl(cfg);
      const requestId = `req-${nextReqId++}`;
      const controller = new AbortController();
      activeControllers.set(requestId, controller);

      const headers = {
        "content-type": "application/json",
        ...resolveAuthHeader(cfg),
      };
      const payload = buildChatPayload(req, true);

      queueMicrotask(async () => {
        try {
          const res = await doFetchWithRetry(
            joinUrl(targetBase, "chat/completions"),
            { method: "POST", headers, body: JSON.stringify(payload) },
            Boolean(cfg.retryOnce),
            controller.signal
          );

          const decoder = new TextDecoder();
          let buffer = "";
          let fullContent = "";
          let usage;
          let sawDone = false;
          const toolCallBuckets = new Map();

          const reader = res.body?.getReader();
          if (!reader) {
            throw makeModelError("INVALID_RESPONSE", "Missing response body stream", null, false);
          }

          while (true) {
            let chunk;
            try {
              chunk = await reader.read();
            } catch (readErr) {
              if (controller.signal.aborted) {
                throw makeModelError("CANCELLED", "Stream cancelled", null, false);
              }
              throw makeModelError(
                "STREAM_INTERRUPTED",
                readErr instanceof Error ? readErr.message : String(readErr),
                null,
                true
              );
            }
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? "";

            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed || !trimmed.startsWith("data:")) continue;
              const dataStr = trimmed.slice(5).trim();
              if (dataStr === "[DONE]") {
                sawDone = true;
                continue;
              }
              let evt;
              try {
                evt = JSON.parse(dataStr);
              } catch {
                continue;
              }
              if (evt.usage) usage = evt.usage;
              const delta = evt?.choices?.[0]?.delta;
              if (typeof delta?.content === "string" && delta.content.length > 0) {
                fullContent += delta.content;
                tauri.emit("model-stream-delta", { requestId, content: delta.content });
              }
              if (Array.isArray(delta?.tool_calls)) {
                for (const tcDelta of delta.tool_calls) {
                  const idx = Number.isInteger(tcDelta.index) ? tcDelta.index : 0;
                  const bucket = toolCallBuckets.get(idx) ?? {
                    id: tcDelta.id || `call_${idx + 1}`,
                    type: "function",
                    function: { name: "", arguments: "" },
                  };
                  if (tcDelta.id) bucket.id = tcDelta.id;
                  if (tcDelta.function?.name) {
                    bucket.function.name += tcDelta.function.name;
                  }
                  if (typeof tcDelta.function?.arguments === "string") {
                    bucket.function.arguments += tcDelta.function.arguments;
                  }
                  toolCallBuckets.set(idx, bucket);
                }
              }
            }
          }

          if (!sawDone) {
            throw makeModelError(
              "STREAM_INTERRUPTED",
              "SSE stream terminated without [DONE] sentinel",
              null,
              true
            );
          }

          const rawToolCalls = [...toolCallBuckets.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, v]) => v);
          const toolCalls = parseIncomingToolCalls(rawToolCalls);
          tauri.emit("model-stream-complete", {
            requestId,
            content: fullContent,
            toolCalls,
            usage,
          });
        } catch (err) {
          const normalized =
            err && typeof err === "object" && "code" in err
              ? err
              : makeModelError(
                  "INTERNAL",
                  err instanceof Error ? err.message : String(err),
                  null,
                  false
                );
          tauri.emit("model-stream-error", { requestId, error: normalized });
        } finally {
          activeControllers.delete(requestId);
        }
      });

      return requestId;
    },
    model_cancel(args) {
      const controller = activeControllers.get(args?.requestId);
      if (controller) controller.abort();
      return null;
    },
  };

  if (tauri) {
    tauri.setCommands(commands);
  }

  return {
    commands,
    setFixedApiKey(nextKey) {
      storedApiKey = nextKey;
    },
  };
}
