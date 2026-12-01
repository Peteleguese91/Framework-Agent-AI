import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSqliteClient,
  isTauriRuntime,
  sqliteClient,
  type PlanStep,
  type ProviderProfile,
  type SaveTaskInput,
  type SessionDetail,
  type SessionRecord,
} from "./index";

const { mockTauriInvoke } = vi.hoisted(() => ({
  mockTauriInvoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mockTauriInvoke,
}));

interface MutableTauriWindow extends Window {
  __TAURI_INTERNALS__?: unknown;
}

function setTauriInternals(value: unknown): void {
  const win = window as MutableTauriWindow;
  if (value === undefined) {
    delete win.__TAURI_INTERNALS__;
  } else {
    win.__TAURI_INTERNALS__ = value;
  }
}

function sampleTask(overrides?: Partial<SaveTaskInput>): SaveTaskInput {
  return {
    id: "task-1",
    sessionId: "sess-1",
    parentTaskId: null,
    goal: "Implement SQLite storage",
    mode: "AGENT",
    status: "RUNNING",
    modelProvider: "ollama",
    modelName: "qwen2.5-coder",
    plan: ["Create schema", "Add tests"],
    steps: [
      { id: "s1", title: "Create schema", status: "DONE" },
      { id: "s2", title: "Add tests", status: "RUNNING" },
    ],
    observations: [],
    toolCalls: [],
    modifiedFiles: ["src/storage/sqliteClient.ts"],
    commands: [],
    errors: [],
    verificationStatus: "PENDING",
    iteration: 1,
    createdAt: 1_700_000_000_000,
    startedAt: 1_700_000_000_050,
    ...overrides,
  };
}

describe("sqliteClient", () => {
  beforeEach(() => {
    setTauriInternals(undefined);
    mockTauriInvoke.mockReset();
  });

  afterEach(() => {
    setTauriInternals(undefined);
    vi.restoreAllMocks();
  });

  it("detects Tauri runtime dynamically via window.__TAURI_INTERNALS__", () => {
    expect(isTauriRuntime()).toBe(false);
    setTauriInternals(null);
    expect(isTauriRuntime()).toBe(false);
    setTauriInternals({});
    expect(isTauriRuntime()).toBe(true);
    setTauriInternals(undefined);
    expect(isTauriRuntime()).toBe(false);
  });

  it("routes all 14 methods to injected invoke with exact db_* command names and camelCase payloads", async () => {
    const mockInvoke =
      vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>();
    const client = createSqliteClient({
      invoke: <T>(command: string, args?: Record<string, unknown>) =>
        (args !== undefined
          ? mockInvoke(command, args)
          : mockInvoke(command)) as Promise<T>,
    });

    const session: SessionRecord = {
      id: "sess-1",
      title: "Session 1",
      workspaceRoot: "/repo",
      createdAt: 100,
      updatedAt: 100,
    };
    const detail: SessionDetail = {
      session,
      messages: [],
      tasks: [],
      steps: [],
    };

    mockInvoke.mockResolvedValueOnce(session);
    expect(
      await client.createSession({ title: "Session 1", workspaceRoot: "/repo" }),
    ).toEqual(session);
    expect(mockInvoke).toHaveBeenLastCalledWith("db_create_session", {
      title: "Session 1",
      workspaceRoot: "/repo",
    });

    mockInvoke.mockResolvedValueOnce([session]);
    expect(await client.listSessions({ limit: 10, offset: 5 })).toEqual([
      session,
    ]);
    expect(mockInvoke).toHaveBeenLastCalledWith("db_list_sessions", {
      limit: 10,
      offset: 5,
    });

    mockInvoke.mockResolvedValueOnce(detail);
    expect(await client.getSession("sess-1")).toEqual(detail);
    expect(mockInvoke).toHaveBeenLastCalledWith("db_get_session", {
      sessionId: "sess-1",
    });

    const multimodalMessage = {
      role: "user" as const,
      content: [
        { type: "text" as const, text: "Look at this" },
        {
          type: "image_url" as const,
          image_url: { url: "data:image/png;base64,AAAA", detail: "low" as const },
        },
      ],
    };
    mockInvoke.mockResolvedValueOnce({
      id: "msg-1",
      sessionId: "sess-1",
      taskId: "task-1",
      ...multimodalMessage,
      name: null,
      toolCallId: null,
      toolCalls: [],
      createdAt: 200,
    });
    const savedMessage = await client.saveMessage(
      "sess-1",
      multimodalMessage,
      "task-1",
    );
    expect(savedMessage.content).toEqual(multimodalMessage.content);
    expect(mockInvoke).toHaveBeenLastCalledWith("db_save_message", {
      sessionId: "sess-1",
      taskId: "task-1",
      message: multimodalMessage,
    });

    const task = sampleTask();
    mockInvoke.mockResolvedValueOnce(undefined);
    await client.saveTask(task);
    expect(mockInvoke).toHaveBeenLastCalledWith("db_save_task", { task });

    const updatedSteps: PlanStep[] = [
      { id: "s1", title: "Create schema", status: "DONE", verification: "ok" },
    ];
    mockInvoke.mockResolvedValueOnce(undefined);
    await client.updatePlanSteps("task-1", updatedSteps);
    expect(mockInvoke).toHaveBeenLastCalledWith("db_update_plan_steps", {
      taskId: "task-1",
      steps: updatedSteps,
    });

    const auditInput = {
      category: "terminal",
      action: "terminal.exec",
      risk: "SAFE",
      approved: true,
      actor: "AGENT",
      sessionId: "sess-1",
      taskId: "task-1",
      details: { exitCode: 0 },
    };
    mockInvoke.mockResolvedValueOnce({
      id: "aud-1",
      ...auditInput,
      target: null,
      outcome: null,
      createdAt: 300,
    });
    await client.appendAudit(auditInput);
    expect(mockInvoke).toHaveBeenLastCalledWith("db_append_audit", {
      entry: auditInput,
    });

    mockInvoke.mockResolvedValueOnce([]);
    await client.queryAudit({ actor: "AGENT", limit: 25 });
    expect(mockInvoke).toHaveBeenLastCalledWith("db_query_audit", {
      filter: { actor: "AGENT", limit: 25 },
    });

    mockInvoke.mockResolvedValueOnce(null);
    expect(await client.getSetting("missing.key")).toBeNull();
    expect(mockInvoke).toHaveBeenLastCalledWith("db_get_setting", {
      key: "missing.key",
    });

    mockInvoke.mockResolvedValueOnce(undefined);
    await client.setSetting("editor.autosave", "delay");
    expect(mockInvoke).toHaveBeenLastCalledWith("db_set_setting", {
      key: "editor.autosave",
      value: "delay",
    });

    const profileInput = {
      id: "prof-1",
      name: "Cloud",
      provider: "openai-compatible" as const,
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o",
      config: { temperature: 0.2 },
      capabilities: { supportsTools: true },
      isDefault: true,
    };
    mockInvoke.mockResolvedValueOnce(undefined);
    await client.saveProviderProfile(profileInput);
    expect(mockInvoke).toHaveBeenLastCalledWith("db_save_provider_profile", {
      profile: profileInput,
    });

    const profiles: ProviderProfile[] = [
      {
        ...profileInput,
        hasApiKey: true,
        createdAt: 400,
        updatedAt: 400,
      },
    ];
    mockInvoke.mockResolvedValueOnce(profiles);
    expect(await client.listProviderProfiles()).toEqual(profiles);
    expect(mockInvoke).toHaveBeenLastCalledWith("db_list_provider_profiles");

    mockInvoke.mockResolvedValueOnce(undefined);
    await client.setProviderApiKey("prof-1", "sk-secret");
    expect(mockInvoke).toHaveBeenLastCalledWith("db_set_provider_api_key", {
      profileId: "prof-1",
      apiKey: "sk-secret",
    });

    mockInvoke.mockResolvedValueOnce(true);
    expect(await client.hasProviderApiKey("prof-1")).toBe(true);
    expect(mockInvoke).toHaveBeenLastCalledWith("db_has_provider_api_key", {
      profileId: "prof-1",
    });
  });

  it("uses @tauri-apps/api/core invoke when __TAURI_INTERNALS__ is present and propagates errors without fallback", async () => {
    setTauriInternals({});
    mockTauriInvoke.mockResolvedValueOnce({
      id: "tauri-sess",
      title: "Tauri Session",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 1,
    });

    const created = await sqliteClient.createSession({ title: "Tauri Session" });
    expect(created.id).toBe("tauri-sess");
    expect(mockTauriInvoke).toHaveBeenCalledWith("db_create_session", {
      title: "Tauri Session",
      workspaceRoot: null,
    });

    mockTauriInvoke.mockRejectedValueOnce(new Error("SQLITE_BUSY"));
    await expect(sqliteClient.getSetting("any")).rejects.toThrow(
      "SQLITE_BUSY",
    );
  });

  it("provides full in-memory lifecycle outside Tauri with clone isolation and zero localStorage usage", async () => {
    const getSpy = vi.spyOn(localStorage, "getItem");
    const setSpy = vi.spyOn(localStorage, "setItem");
    const removeSpy = vi.spyOn(localStorage, "removeItem");
    const clearSpy = vi.spyOn(localStorage, "clear");

    const client = createSqliteClient({ isTauri: () => false });

    const s1 = await client.createSession({
      title: "First",
      workspaceRoot: "/ws/a",
    });
    const s2 = await client.createSession({
      title: "Second",
      workspaceRoot: "/ws/b",
    });
    expect(s1.id).not.toBe(s2.id);

    const paged = await client.listSessions({ limit: 1, offset: 0 });
    expect(paged).toHaveLength(1);

    await client.saveTask(sampleTask({ id: "t1", sessionId: s1.id }));
    await client.saveMessage(
      s1.id,
      {
        role: "user",
        content: [
          { type: "text", text: "Check screen" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,BBBB" },
          },
        ],
      },
      "t1",
    );
    await client.updatePlanSteps("t1", [
      { id: "s1", title: "Create schema", status: "DONE", verification: "ok" },
      { id: "s2", title: "Add tests", status: "DONE", verification: "passed" },
    ]);

    const detail = await client.getSession(s1.id);
    expect(detail.session.id).toBe(s1.id);
    expect(detail.messages).toHaveLength(1);
    expect(detail.tasks).toHaveLength(1);
    expect(detail.tasks[0]?.steps[1]?.status).toBe("DONE");
    expect(detail.steps).toHaveLength(2);

    // Clone isolation: mutating returned detail must not affect stored state
    detail.session.title = "MUTATED";
    const freshDetail = await client.getSession(s1.id);
    expect(freshDetail.session.title).toBe("First");

    await expect(client.getSession("missing-session")).rejects.toThrow(
      "Session not found",
    );
    await expect(client.updatePlanSteps("missing-task", [])).rejects.toThrow(
      "Task not found",
    );

    await client.appendAudit({
      category: "computer",
      action: "open_app",
      risk: "DANGEROUS",
      approved: false,
      actor: "AGENT",
      sessionId: s1.id,
      createdAt: 1000,
    });
    await client.appendAudit({
      category: "terminal",
      action: "exec",
      risk: "SAFE",
      approved: true,
      actor: "USER",
      sessionId: s1.id,
      createdAt: 2000,
    });

    const filteredAudit = await client.queryAudit({
      actor: "AGENT",
      risk: "DANGEROUS",
    });
    expect(filteredAudit).toHaveLength(1);
    expect(filteredAudit[0]?.action).toBe("open_app");

    expect(await client.getSetting("theme")).toBeNull();
    const prefs = { dark: true, nested: [1, 2] };
    await client.setSetting("theme", prefs);
    prefs.nested.push(3);
    expect(await client.getSetting("theme")).toEqual({
      dark: true,
      nested: [1, 2],
    });

    await client.saveProviderProfile({
      id: "p1",
      name: "OpenAI",
      provider: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o",
      isDefault: true,
    });
    expect(await client.hasProviderApiKey("p1")).toBe(false);
    await client.setProviderApiKey("p1", "sk-live-secret");
    expect(await client.hasProviderApiKey("p1")).toBe(true);

    // Updating profile metadata preserves API key and never exposes raw key
    await client.saveProviderProfile({
      id: "p1",
      name: "OpenAI Updated",
      provider: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1",
      isDefault: true,
    });
    expect(await client.hasProviderApiKey("p1")).toBe(true);
    const profiles = await client.listProviderProfiles();
    expect(profiles).toHaveLength(1);
    expect(profiles[0]?.hasApiKey).toBe(true);
    expect(JSON.stringify(profiles)).not.toContain("sk-live-secret");

    await client.setProviderApiKey("p1", "   ");
    expect(await client.hasProviderApiKey("p1")).toBe(false);

    expect(getSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(clearSpy).not.toHaveBeenCalled();
  });
});
