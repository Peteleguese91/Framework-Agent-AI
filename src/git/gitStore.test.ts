import { beforeEach, describe, expect, it, vi } from "vitest";
import { useGitStore } from "./gitStore";

const api = vi.hoisted(() => ({ status: vi.fn(), diff: vi.fn(), stage: vi.fn(), unstage: vi.fn() }));
vi.mock("./gitApi", () => ({ gitApi: api }));

describe("gitStore", () => {
  beforeEach(() => { vi.clearAllMocks(); useGitStore.getState().reset(); });
  it("loads changes and a selected diff", async () => {
    const change = { path: "src/a.ts", originalPath: null, indexStatus: " ", worktreeStatus: "M" };
    api.status.mockResolvedValue([change]); api.diff.mockResolvedValue("diff --git");
    await useGitStore.getState().refresh();
    await useGitStore.getState().select(change.path, false);
    expect(api.diff).toHaveBeenCalledWith("src/a.ts", false);
    expect(useGitStore.getState()).toMatchObject({ changes: [change], diff: "diff --git", error: null });
  });
  it("keeps errors visible", async () => {
    api.status.mockRejectedValue(new Error("not a repository"));
    await useGitStore.getState().refresh();
    expect(useGitStore.getState().error).toBe("not a repository");
  });
});
