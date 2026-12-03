import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useWorkspaceStore } from "../project/workspaceStore";
import { memoryApi, type MemoryEntry } from "./memoryApi";
import { mcpApi, mcpConfigSchema, type McpTool } from "../plugins/mcpApi";

export function KnowledgePanel() {
  const root = useWorkspaceStore((s) => s.workspace?.root);
  const [query, setQuery] = useState("");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [entries, setEntries] = useState<MemoryEntry[]>([]);
  const [endpoint, setEndpoint] = useState("");
  const [tools, setTools] = useState<McpTool[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [servers, setServers] = useState<Array<{ id: string; name?: string; connected?: boolean }>>([]);

  const refreshMcp = useCallback(async () => {
    try {
      const [nextServers, nextTools] = await Promise.all([
        invoke<Array<{ id: string; name?: string; connected?: boolean }>>("mcp_list_servers"),
        invoke<McpTool[]>("mcp_refresh_tools"),
      ]);
      setServers(Array.isArray(nextServers) ? nextServers : []);
      setTools(Array.isArray(nextTools) ? nextTools : []);
    } catch {
      /* Manual endpoint mode remains available. */
    }
  }, []);

  useEffect(() => {
    void refreshMcp();
  }, [refreshMcp]);

  const refreshMemory = useCallback(async () => {
    try {
      const value = await memoryApi.list(root);
      setEntries(Array.isArray(value) ? value : []);
    } catch {
      setEntries([]);
    }
  }, [root]);

  useEffect(() => {
    void refreshMemory();
  }, [refreshMemory]);

  const search = async () => {
    try {
      setEntries(await memoryApi.search(query || content || title, root));
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  };

  const add = async () => {
    if (!content.trim()) return;
    try {
      await memoryApi.save({
        scope: "project",
        workspaceRoot: root,
        title: title.trim() || content.trim().slice(0, 80),
        content: content.trim(),
      });
      setTitle("");
      setContent("");
      setEntries(await memoryApi.search(content.trim(), root));
    } catch (e) {
      setError(String(e));
    }
  };

  const connect = async () => {
    const parsed = mcpConfigSchema.safeParse({ endpoint });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Indirizzo MCP non valido");
      return;
    }
    try {
      setTools(await mcpApi.listTools(parsed.data));
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <div className="kiri-knowledge-stack" aria-label="Memory and MCP">
      <section className="kiri-settings-card kiri-knowledge-card" aria-label="Project memory">
        <div className="kiri-knowledge-head">
          <strong>Memoria del progetto</strong>
          <p>Salva note, preferenze o dettagli che Kiri deve ricordare.</p>
        </div>

        <div className="kiri-knowledge-row">
          <input
            aria-label="Search query"
            placeholder="Cerca nella memoria…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button type="button" className="control-action" onClick={() => void search()}>
            Cerca
          </button>
        </div>

        <input
          aria-label="Title"
          placeholder="Titolo (es. Stile codice)"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />

        <div className="kiri-knowledge-row">
          <textarea
            aria-label="Content"
            placeholder="Scrivi cosa deve ricordare Kiri…"
            rows={2}
            value={content}
            onChange={(e) => setContent(e.target.value)}
          />
          <button type="button" className="control-action" aria-label="Add memory" onClick={() => void add()}>
            Salva
          </button>
        </div>

        {entries.length > 0 ? (
          <div className="kiri-knowledge-list">
            {entries.map((e) => (
              <article key={e.id} className="kiri-knowledge-item">
                <div>
                  <strong>{e.title}</strong>
                  <p>{e.content}</p>
                </div>
                <button
                  type="button"
                  className="kiri-knowledge-del"
                  onClick={() => void memoryApi.delete(e.id).then(refreshMemory)}
                >
                  Elimina
                </button>
              </article>
            ))}
          </div>
        ) : null}
      </section>

      <section className="kiri-settings-card kiri-knowledge-card" aria-label="MCP servers">
        <div className="kiri-knowledge-head">
          <strong>Server MCP</strong>
          <p>Collega un server MCP esterno per aggiungere nuovi strumenti a Kiri.</p>
        </div>

        <div className="kiri-knowledge-row">
          <input
            aria-label="MCP endpoint"
            placeholder="https://…/mcp"
            value={endpoint}
            onChange={(e) => setEndpoint(e.target.value)}
          />
          <button type="button" className="control-action" onClick={() => void connect()}>
            Verifica
          </button>
          <button type="button" className="control-action" onClick={() => void refreshMcp()}>
            Aggiorna
          </button>
        </div>

        {servers.length > 0 ? (
          <ul className="kiri-knowledge-ul">
            {servers.map((server) => (
              <li key={server.id}>
                <strong>{server.name ?? server.id}</strong> — {server.connected ? "Connesso" : "Disconnesso"}
              </li>
            ))}
          </ul>
        ) : null}

        {tools.length > 0 ? (
          <ul className="kiri-knowledge-ul">
            {tools.map((t) => (
              <li key={t.name}>
                <strong>{t.name}</strong>: {t.description}
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      {error ? (
        <div role="alert" className="error-text">
          {error}
        </div>
      ) : null}
    </div>
  );
}
