import { describe, expect, it } from "vitest";
import { ApprovalManager } from "./approval";
import { analyzeCommandRisk } from "./commandRisk";

describe("agent safety policy", () => {
  const approvals = new ApprovalManager(() => undefined);
  it("gates moderate actions in AGENT but not AUTONOMOUS, and always gates dangerous actions", () => {
    expect(approvals.requiresApproval("AGENT", "SAFE")).toBe(false);
    expect(approvals.requiresApproval("AGENT", "MODERATE")).toBe(true);
    expect(approvals.requiresApproval("AUTONOMOUS", "MODERATE")).toBe(false);
    expect(approvals.requiresApproval("AGENT", "DANGEROUS")).toBe(true);
    expect(approvals.requiresApproval("AUTONOMOUS", "DANGEROUS")).toBe(true);
  });
  it("classifies traversal, destructive commands, interpreters, and unknown tools conservatively", () => {
    expect(analyzeCommandRisk("cat", ["../secret"]).risk).toBe("DANGEROUS");
    expect(analyzeCommandRisk("rm", ["-rf", "."]).risk).toBe("DANGEROUS");
    expect(analyzeCommandRisk("git", ["reset", "--hard"]).risk).toBe("DANGEROUS");
    expect(analyzeCommandRisk("sh", ["-c", "echo ok"]).risk).toBe("DANGEROUS");
    expect(analyzeCommandRisk("custom-tool", []).risk).toBe("MODERATE");
    expect(analyzeCommandRisk("npm", ["run", "build"]).risk).toBe("SAFE");
    expect(analyzeCommandRisk("npm", ["run", "release"]).risk).toBe("MODERATE");
    expect(analyzeCommandRisk("git", ["-C", "subproject", "status"]).risk).toBe("SAFE");
    expect(analyzeCommandRisk("git", ["-c", "alias.run=!sh", "status"]).risk).toBe("DANGEROUS");
    expect(analyzeCommandRisk("ls && rm -rf .", []).risk).toBe("DANGEROUS");
    expect(analyzeCommandRisk("cat", ["--file=/etc/passwd"]).outsideWorkspace).toBe(true);
  });
  it.each([
    ["perl", ["-e", "print 1"]], ["ruby", ["-e", "puts 1"]], ["awk", ["BEGIN{system(\"id\")}"]],
    ["env", ["sh"]], ["xargs", ["rm"]], ["curl", ["https://example.test"]], ["wget", ["https://example.test"]],
    ["dd", ["if=a", "of=b"]], ["mv", ["a", "b"]], ["find", [".", "-execdir", "id", ";"]],
    ["git", ["-C", "repo", "push", "--force-with-lease"]], ["git", ["push", "origin", "+main"]],
  ])("classifies %s bypass-capable invocation as dangerous", (command, args) => {
    expect(analyzeCommandRisk(command, args).risk).toBe("DANGEROUS");
  });
});
