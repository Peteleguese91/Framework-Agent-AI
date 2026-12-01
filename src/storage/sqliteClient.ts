import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import type {
  AuditLogEntry,
  AuditLogInput,
  AuditQueryFilter,
  CreateSessionInput,
  ListSessionsInput,
  MessageRecord,
  PlanStep,
  PlanStepRecord,
  ProviderProfile,
  SaveMessageInput,
  SaveProviderProfileInput,
  SaveTaskInput,
  SessionDetail,
  SessionRecord,
  StoredAgentTask,
} from "./types";

interface TauriWindow extends Window {
  __TAURI_INTERNALS__?: unknown;
}

export type IpcInvoke = <T>(
  command: string,
  args?: Record<string, unknown>,
) => Promise<T>;

export interface SqliteClientOptions {
  invoke?: IpcInvoke;
  isTauri?: () => boolean;
}

export interface SqliteClient {
  createSession(input?: CreateSessionInput): Promise<SessionRecord>;
  listSessions(input?: ListSessionsInput): Promise<SessionRecord[]>;
  getSession(sessionId: string): Promise<SessionDetail>;
  saveMessage(
    sessionId: string,
    message: SaveMessageInput,
    taskId?: string | null,
  ): Promise<MessageRecord>;
  saveTask(task: SaveTaskInput): Promise<void>;
  updatePlanSteps(taskId: string, steps: PlanStep[]): Promise<void>;
  appendAudit(entry: AuditLogInput): Promise<AuditLogEntry>;
  queryAudit(filter?: AuditQueryFilter): Promise<AuditLogEntry[]>;
  getSetting<T = unknown>(key: string): Promise<T | null>;
  setSetting<T = unknown>(key: string, value: T): Promise<void>;
  saveProviderProfile(profile: SaveProviderProfileInput): Promise<void>;
  listProviderProfiles(): Promise<ProviderProfile[]>;
  setProviderApiKey(profileId: string, apiKey: string | null): Promise<void>;
  hasProviderApiKey(profileId: string): Promise<boolean>;
}

export function isTauriRuntime(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  const internals = (window as TauriWindow).__TAURI_INTERNALS__;
  return internals !== undefined && internals !== null;
}

function generateId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function normalizeNonEmpty(value?: string | null): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

class MemorySqliteFallback implements SqliteClient {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly messages: MessageRecord[] = [];
  private readonly tasks = new Map<string, StoredAgentTask>();
  private readonly stepsByTask = new Map<string, PlanStepRecord[]>();
  private readonly auditEntries: AuditLogEntry[] = [];
  private readonly settings = new Map<string, unknown>();
  private readonly profiles = new Map<
    string,
    Omit<ProviderProfile, "hasApiKey">
  >();
  private readonly apiKeys = new Map<string, string>();

  createSession(input?: CreateSessionInput): Promise<SessionRecord> {
    const now = Date.now();
    const session: SessionRecord = {
      id: generateId(),
      title: normalizeNonEmpty(input?.title) ?? "New Session",
      workspaceRoot: normalizeNonEmpty(input?.workspaceRoot),
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(session.id, structuredClone(session));
    return Promise.resolve(structuredClone(session));
  }

  listSessions(input?: ListSessionsInput): Promise<SessionRecord[]> {
    const limit = input?.limit ?? 100;
    const offset = input?.offset ?? 0;
    const sorted = [...this.sessions.values()].sort(
      (a, b) => b.updatedAt - a.updatedAt,
    );
    return Promise.resolve(
      structuredClone(sorted.slice(offset, offset + limit)),
    );
  }

  getSession(sessionId: string): Promise<SessionDetail> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return Promise.reject(new Error(`Session not found: ${sessionId}`));
    }
    const messages = this.messages
      .filter((msg) => msg.sessionId === sessionId)
      .sort((a, b) => a.createdAt - b.createdAt);

    const tasks = [...this.tasks.values()]
      .filter((task) => task.sessionId === sessionId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((task) => {
        const records = this.stepsByTask.get(task.id) ?? [];
        const planSteps: PlanStep[] = records.map((rec) => ({
          id: rec.id,
          title: rec.title,
          status: rec.status,
          verification: rec.verification,
          stepOrder: rec.stepOrder,
          updatedAt: rec.updatedAt,
        }));
        return {
          ...structuredClone(task),
          steps: structuredClone(planSteps),
        };
      });

    const steps: PlanStepRecord[] = [];
    for (const task of tasks) {
      const records = this.stepsByTask.get(task.id) ?? [];
      steps.push(...structuredClone(records));
    }

    return Promise.resolve({
      session: structuredClone(session),
      messages: structuredClone(messages),
      tasks,
      steps,
    });
  }

  saveMessage(
    sessionId: string,
    message: SaveMessageInput,
    taskId?: string | null,
  ): Promise<MessageRecord> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return Promise.reject(new Error(`Session not found: ${sessionId}`));
    }
    const createdAt = message.createdAt ?? Date.now();
    const record: MessageRecord = {
      id: normalizeNonEmpty(message.id) ?? generateId(),
      sessionId,
      taskId: taskId ?? null,
      role: message.role,
      content: structuredClone(message.content),
      name: message.name ?? null,
      toolCallId: message.toolCallId ?? null,
      toolCalls: structuredClone(message.toolCalls ?? []),
      createdAt,
    };

    const existingIndex = this.messages.findIndex((m) => m.id === record.id);
    if (existingIndex >= 0) {
      this.messages[existingIndex] = structuredClone(record);
    } else {
      this.messages.push(structuredClone(record));
    }
    session.updatedAt = Math.max(session.updatedAt, createdAt);
    return Promise.resolve(structuredClone(record));
  }

  saveTask(task: SaveTaskInput): Promise<void> {
    const taskId = task.id.trim();
    if (!taskId) {
      return Promise.reject(new Error("Task id cannot be empty"));
    }
    const now = Date.now();
    const normalizedSteps: PlanStepRecord[] = task.steps.map((step, index) => ({
      id: step.id,
      taskId,
      stepOrder: step.stepOrder ?? index,
      title: step.title,
      status: step.status,
      verification: step.verification ?? null,
      updatedAt: step.updatedAt ?? now,
    }));

    const stored: StoredAgentTask = {
      id: taskId,
      sessionId: task.sessionId ?? null,
      parentTaskId: task.parentTaskId ?? null,
      goal: task.goal,
      mode: task.mode,
      status: task.status,
      modelProvider: task.modelProvider ?? null,
      modelName: task.modelName ?? null,
      plan: structuredClone(task.plan),
      steps: normalizedSteps.map((rec) => ({
        id: rec.id,
        title: rec.title,
        status: rec.status,
        verification: rec.verification,
        stepOrder: rec.stepOrder,
        updatedAt: rec.updatedAt,
      })),
      observations: structuredClone(task.observations),
      toolCalls: structuredClone(task.toolCalls),
      modifiedFiles: structuredClone(task.modifiedFiles),
      commands: structuredClone(task.commands),
      errors: structuredClone(task.errors),
      verificationStatus: task.verificationStatus,
      finalResult: task.finalResult ?? null,
      iteration: task.iteration,
      createdAt: task.createdAt,
      startedAt: task.startedAt ?? null,
      finishedAt: task.finishedAt ?? null,
      updatedAt: now,
      summary: task.summary !== undefined ? structuredClone(task.summary) : null,
    };

    this.tasks.set(taskId, structuredClone(stored));
    this.stepsByTask.set(taskId, structuredClone(normalizedSteps));

    if (stored.sessionId) {
      const sess = this.sessions.get(stored.sessionId);
      if (sess) {
        sess.updatedAt = Math.max(sess.updatedAt, now);
      }
    }
    return Promise.resolve();
  }

  updatePlanSteps(taskId: string, steps: PlanStep[]): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) {
      return Promise.reject(new Error(`Task not found: ${taskId}`));
    }
    const now = Date.now();
    const normalized: PlanStepRecord[] = steps.map((step, index) => ({
      id: step.id,
      taskId,
      stepOrder: step.stepOrder ?? index,
      title: step.title,
      status: step.status,
      verification: step.verification ?? null,
      updatedAt: step.updatedAt ?? now,
    }));
    this.stepsByTask.set(taskId, structuredClone(normalized));
    task.steps = normalized.map((rec) => ({
      id: rec.id,
      title: rec.title,
      status: rec.status,
      verification: rec.verification,
      stepOrder: rec.stepOrder,
      updatedAt: rec.updatedAt,
    }));
    task.updatedAt = now;
    return Promise.resolve();
  }

  appendAudit(entry: AuditLogInput): Promise<AuditLogEntry> {
    const record: AuditLogEntry = {
      id: normalizeNonEmpty(entry.id) ?? generateId(),
      category: entry.category,
      action: entry.action,
      risk: entry.risk,
      approved: entry.approved ?? null,
      actor: entry.actor,
      sessionId: entry.sessionId ?? null,
      taskId: entry.taskId ?? null,
      target: entry.target ?? null,
      outcome: entry.outcome ?? null,
      details:
        entry.details !== undefined ? structuredClone(entry.details) : null,
      createdAt: entry.createdAt ?? Date.now(),
    };
    this.auditEntries.push(structuredClone(record));
    return Promise.resolve(structuredClone(record));
  }

  queryAudit(filter?: AuditQueryFilter): Promise<AuditLogEntry[]> {
    const filtered = this.auditEntries.filter((entry) => {
      if (filter?.sessionId !== undefined && entry.sessionId !== filter.sessionId) {
        return false;
      }
      if (filter?.taskId !== undefined && entry.taskId !== filter.taskId) {
        return false;
      }
      if (filter?.actor !== undefined && entry.actor !== filter.actor) {
        return false;
      }
      if (filter?.category !== undefined && entry.category !== filter.category) {
        return false;
      }
      if (filter?.risk !== undefined && entry.risk !== filter.risk) {
        return false;
      }
      if (filter?.sinceMs !== undefined && entry.createdAt < filter.sinceMs) {
        return false;
      }
      if (filter?.untilMs !== undefined && entry.createdAt > filter.untilMs) {
        return false;
      }
      return true;
    });

    const sorted = [...filtered].reverse().sort((a, b) => b.createdAt - a.createdAt);
    const limit = filter?.limit ?? 200;
    const offset = filter?.offset ?? 0;
    return Promise.resolve(
      structuredClone(sorted.slice(offset, offset + limit)),
    );
  }

  getSetting<T = unknown>(key: string): Promise<T | null> {
    if (!this.settings.has(key)) {
      return Promise.resolve(null);
    }
    return Promise.resolve(structuredClone(this.settings.get(key)) as T);
  }

  setSetting<T = unknown>(key: string, value: T): Promise<void> {
    if (!key.trim()) {
      return Promise.reject(new Error("Setting key cannot be empty"));
    }
    this.settings.set(key, structuredClone(value));
    return Promise.resolve();
  }

  saveProviderProfile(profile: SaveProviderProfileInput): Promise<void> {
    if (!profile.id.trim()) {
      return Promise.reject(new Error("Provider profile id cannot be empty"));
    }
    const now = Date.now();
    const isDefault = profile.isDefault ?? false;
    if (isDefault) {
      for (const existing of this.profiles.values()) {
        existing.isDefault = false;
      }
    }
    const previous = this.profiles.get(profile.id);
    this.profiles.set(profile.id, {
      id: profile.id,
      name: profile.name,
      provider: profile.provider,
      baseUrl: profile.baseUrl,
      model: profile.model ?? "",
      config: structuredClone(profile.config ?? {}),
      capabilities: structuredClone(profile.capabilities ?? {}),
      isDefault,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    });
    return Promise.resolve();
  }

  listProviderProfiles(): Promise<ProviderProfile[]> {
    const list = [...this.profiles.values()]
      .sort((a, b) => {
        if (a.isDefault !== b.isDefault) {
          return a.isDefault ? -1 : 1;
        }
        return b.updatedAt - a.updatedAt;
      })
      .map((profile) => ({
        ...structuredClone(profile),
        hasApiKey: this.apiKeys.has(profile.id),
      }));
    return Promise.resolve(list);
  }

  setProviderApiKey(profileId: string, apiKey: string | null): Promise<void> {
    if (!this.profiles.has(profileId)) {
      return Promise.reject(
        new Error(`Provider profile not found: ${profileId}`),
      );
    }
    const cleaned = normalizeNonEmpty(apiKey);
    if (cleaned === null) {
      this.apiKeys.delete(profileId);
    } else {
      this.apiKeys.set(profileId, cleaned);
    }
    const existing = this.profiles.get(profileId);
    if (existing) {
      existing.updatedAt = Date.now();
    }
    return Promise.resolve();
  }

  hasProviderApiKey(profileId: string): Promise<boolean> {
    return Promise.resolve(this.apiKeys.has(profileId));
  }
}

export function createSqliteClient(
  options?: SqliteClientOptions,
): SqliteClient {
  const fallback = new MemorySqliteFallback();
  const detectTauri = options?.isTauri ?? isTauriRuntime;

  const resolveInvoke = (): IpcInvoke | null => {
    if (options?.invoke) {
      return options.invoke;
    }
    return detectTauri() ? tauriInvoke : null;
  };

  return {
    createSession(input?: CreateSessionInput): Promise<SessionRecord> {
      const invokeFn = resolveInvoke();
      if (!invokeFn) {
        return fallback.createSession(input);
      }
      return invokeFn<SessionRecord>("db_create_session", {
        title: input?.title ?? null,
        workspaceRoot: input?.workspaceRoot ?? null,
      });
    },

    listSessions(input?: ListSessionsInput): Promise<SessionRecord[]> {
      const invokeFn = resolveInvoke();
      if (!invokeFn) {
        return fallback.listSessions(input);
      }
      return invokeFn<SessionRecord[]>("db_list_sessions", {
        limit: input?.limit ?? null,
        offset: input?.offset ?? null,
      });
    },

    getSession(sessionId: string): Promise<SessionDetail> {
      const invokeFn = resolveInvoke();
      if (!invokeFn) {
        return fallback.getSession(sessionId);
      }
      return invokeFn<SessionDetail>("db_get_session", { sessionId });
    },

    saveMessage(
      sessionId: string,
      message: SaveMessageInput,
      taskId?: string | null,
    ): Promise<MessageRecord> {
      const invokeFn = resolveInvoke();
      if (!invokeFn) {
        return fallback.saveMessage(sessionId, message, taskId);
      }
      return invokeFn<MessageRecord>("db_save_message", {
        sessionId,
        taskId: taskId ?? null,
        message,
      });
    },

    saveTask(task: SaveTaskInput): Promise<void> {
      const invokeFn = resolveInvoke();
      if (!invokeFn) {
        return fallback.saveTask(task);
      }
      return invokeFn<void>("db_save_task", { task });
    },

    updatePlanSteps(taskId: string, steps: PlanStep[]): Promise<void> {
      const invokeFn = resolveInvoke();
      if (!invokeFn) {
        return fallback.updatePlanSteps(taskId, steps);
      }
      return invokeFn<void>("db_update_plan_steps", { taskId, steps });
    },

    appendAudit(entry: AuditLogInput): Promise<AuditLogEntry> {
      const invokeFn = resolveInvoke();
      if (!invokeFn) {
        return fallback.appendAudit(entry);
      }
      return invokeFn<AuditLogEntry>("db_append_audit", { entry });
    },

    queryAudit(filter?: AuditQueryFilter): Promise<AuditLogEntry[]> {
      const invokeFn = resolveInvoke();
      if (!invokeFn) {
        return fallback.queryAudit(filter);
      }
      return invokeFn<AuditLogEntry[]>("db_query_audit", {
        filter: filter ?? null,
      });
    },

    getSetting<T = unknown>(key: string): Promise<T | null> {
      const invokeFn = resolveInvoke();
      if (!invokeFn) {
        return fallback.getSetting<T>(key);
      }
      return invokeFn<T | null>("db_get_setting", { key });
    },

    setSetting<T = unknown>(key: string, value: T): Promise<void> {
      const invokeFn = resolveInvoke();
      if (!invokeFn) {
        return fallback.setSetting<T>(key, value);
      }
      return invokeFn<void>("db_set_setting", { key, value });
    },

    saveProviderProfile(profile: SaveProviderProfileInput): Promise<void> {
      const invokeFn = resolveInvoke();
      if (!invokeFn) {
        return fallback.saveProviderProfile(profile);
      }
      return invokeFn<void>("db_save_provider_profile", { profile });
    },

    listProviderProfiles(): Promise<ProviderProfile[]> {
      const invokeFn = resolveInvoke();
      if (!invokeFn) {
        return fallback.listProviderProfiles();
      }
      return invokeFn<ProviderProfile[]>("db_list_provider_profiles");
    },

    setProviderApiKey(
      profileId: string,
      apiKey: string | null,
    ): Promise<void> {
      const invokeFn = resolveInvoke();
      if (!invokeFn) {
        return fallback.setProviderApiKey(profileId, apiKey);
      }
      return invokeFn<void>("db_set_provider_api_key", {
        profileId,
        apiKey,
      });
    },

    hasProviderApiKey(profileId: string): Promise<boolean> {
      const invokeFn = resolveInvoke();
      if (!invokeFn) {
        return fallback.hasProviderApiKey(profileId);
      }
      return invokeFn<boolean>("db_has_provider_api_key", { profileId });
    },
  };
}

export const sqliteClient: SqliteClient = createSqliteClient();
