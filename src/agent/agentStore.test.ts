import { describe, expect, it, vi } from "vitest";
import { createSqliteClient } from "../storage";
import { loadAgentHistory, taskSummary } from "./agentStore";
import type { AgentTask } from "./types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const task = (id: string, createdAt: number): AgentTask => ({
  id, goal: `Task ${id}`, mode: "AGENT", status: "COMPLETED", createdAt, startedAt: createdAt + 1,
  finishedAt: createdAt + 2, plan: ["Inspect"], steps: [],
  observations: [{ tool: "fs.list", status: "success", summary: "5 entries", truncated: false, durationMs: 4 }],
  toolCalls: [], modifiedFiles: [], commands: [], errors: [], verificationStatus: "NOT_REQUIRED",
  finalResult: "Five files found.", iteration: 2,
});

describe("agent SQLite persistence helpers", () => {
  it("builds an isolated UI summary from a stored task", () => {
    const source = task("task-1", 10);
    const summary = taskSummary({ id: source.id, goal: source.goal, status: source.status,
      createdAt: source.createdAt, finishedAt: source.finishedAt ?? null,
      modifiedFiles: source.modifiedFiles, commands: source.commands, finalResult: source.finalResult ?? null });
    expect(summary).toMatchObject({ id: "task-1", commands: 0, finalResult: "Five files found." });
    summary.modifiedFiles.push("mutated");
    expect(source.modifiedFiles).toEqual([]);
  });

  it("hydrates the newest twenty tasks across SQLite sessions without localStorage", async () => {
    const getSpy = vi.spyOn(localStorage, "getItem");
    const setSpy = vi.spyOn(localStorage, "setItem");
    const client = createSqliteClient({ isTauri: () => false });
    const first = await client.createSession({ title: "First", workspaceRoot: "/repo" });
    const second = await client.createSession({ title: "Second", workspaceRoot: "/repo" });
    for (let index = 0; index < 22; index += 1) {
      const value = task(`task-${index}`, index * 10);
      await client.saveTask({ ...value, sessionId: index % 2 ? first.id : second.id });
    }

    const history = await loadAgentHistory(client);
    expect(history).toHaveLength(20);
    expect(history[0]?.id).toBe("task-21");
    expect(history.at(-1)?.id).toBe("task-2");
    expect(getSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();
  });

  it("skips a session that cannot be read while hydrating other history", async () => {
    const client = createSqliteClient({ isTauri: () => false });
    const session = await client.createSession({ title: "Good" });
    await client.saveTask({ ...task("good", 1), sessionId: session.id });
    const wrapped = {
      ...client,
      listSessions: () => Promise.resolve([{ ...session, id: "missing" }, session]),
    };
    await expect(loadAgentHistory(wrapped)).resolves.toEqual([expect.objectContaining({ id: "good" })]);
  });
});
