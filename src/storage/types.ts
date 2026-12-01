import type {
  AgentCommandRecord,
  AgentMode,
  AgentStatus,
  AgentStep,
  AgentStepStatus,
  AgentTask,
  AgentToolRecord,
  ToolObservation,
  VerificationStatus,
} from "../agent/types";
import type {
  ModelCapabilities,
  ProviderSettings,
  ToolCall,
} from "../models/types";

export type ProviderKind = ProviderSettings["provider"];
export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface StoredTextContentPart {
  type: "text";
  text: string;
}

export interface StoredImageUrlContentPart {
  type: "image_url";
  image_url: {
    url: string;
    detail?: "low" | "high" | "auto";
  };
}

export type StoredMessageContentPart =
  | StoredTextContentPart
  | StoredImageUrlContentPart;

export type StoredMessageContent = string | StoredMessageContentPart[] | null;

export interface SessionRecord {
  id: string;
  title: string;
  workspaceRoot: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateSessionInput {
  title?: string | null;
  workspaceRoot?: string | null;
}

export interface ListSessionsInput {
  limit?: number;
  offset?: number;
}

export interface PlanStep extends AgentStep {
  verification?: string | null;
  stepOrder?: number;
  updatedAt?: number;
}

export interface PlanStepRecord {
  id: string;
  taskId: string;
  stepOrder: number;
  title: string;
  status: AgentStepStatus;
  verification: string | null;
  updatedAt: number;
}

export interface SaveMessageInput {
  id?: string;
  role: MessageRole;
  content: StoredMessageContent;
  name?: string | null;
  toolCallId?: string | null;
  toolCalls?: ToolCall[];
  createdAt?: number;
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  taskId: string | null;
  role: MessageRole;
  content: StoredMessageContent;
  name: string | null;
  toolCallId: string | null;
  toolCalls: ToolCall[];
  createdAt: number;
}

export interface SaveTaskInput extends Omit<AgentTask, "steps"> {
  sessionId?: string | null;
  parentTaskId?: string | null;
  modelProvider?: string | null;
  modelName?: string | null;
  steps: PlanStep[];
  summary?: unknown;
}

export interface StoredAgentTask {
  id: string;
  sessionId: string | null;
  parentTaskId: string | null;
  goal: string;
  mode: Exclude<AgentMode, "ASK">;
  status: AgentStatus;
  modelProvider: string | null;
  modelName: string | null;
  plan: string[];
  steps: PlanStep[];
  observations: ToolObservation[];
  toolCalls: AgentToolRecord[];
  modifiedFiles: string[];
  commands: AgentCommandRecord[];
  errors: string[];
  verificationStatus: VerificationStatus;
  finalResult: string | null;
  iteration: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  updatedAt: number;
  summary: unknown;
}

export interface SessionDetail {
  session: SessionRecord;
  messages: MessageRecord[];
  tasks: StoredAgentTask[];
  steps: PlanStepRecord[];
}

export type AuditActor = "USER" | "AGENT" | "SYSTEM";

export interface AuditLogInput {
  id?: string;
  category: string;
  action: string;
  risk: string;
  approved?: boolean | null;
  actor: AuditActor | (string & {});
  sessionId?: string | null;
  taskId?: string | null;
  target?: string | null;
  outcome?: string | null;
  details?: unknown;
  createdAt?: number;
}

export interface AuditLogEntry {
  id: string;
  category: string;
  action: string;
  risk: string;
  approved: boolean | null;
  actor: string;
  sessionId: string | null;
  taskId: string | null;
  target: string | null;
  outcome: string | null;
  details: unknown;
  createdAt: number;
}

export interface AuditQueryFilter {
  sessionId?: string;
  taskId?: string;
  actor?: string;
  category?: string;
  risk?: string;
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
  offset?: number;
}

export interface SaveProviderProfileInput {
  id: string;
  name: string;
  provider: ProviderKind;
  baseUrl: string;
  model?: string;
  config?: ProviderSettings | Record<string, unknown>;
  capabilities?: ModelCapabilities | Record<string, unknown>;
  isDefault?: boolean;
}

export interface ProviderProfile {
  id: string;
  name: string;
  provider: ProviderKind;
  baseUrl: string;
  model: string;
  config: ProviderSettings | Record<string, unknown>;
  capabilities: ModelCapabilities | Record<string, unknown>;
  isDefault: boolean;
  hasApiKey: boolean;
  createdAt: number;
  updatedAt: number;
}
