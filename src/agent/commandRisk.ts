import type { AgentRisk } from "./types";

const SAFE = new Set(["pwd", "ls", "dir", "cat", "type", "rg", "grep", "findstr", "where", "which"]);
const DANGEROUS = new Set([
  "rm", "rmdir", "del", "erase", "sudo", "shutdown", "reboot", "mkfs", "diskpart", "format", "chmod", "chown",
  "dd", "mv", "curl", "wget",
]);
const FORMATTERS = new Set(["prettier", "rustfmt", "black", "ruff"]);
const INTERPRETERS = new Set([
  "sh", "bash", "zsh", "dash", "fish", "ksh", "cmd", "powershell", "pwsh",
  "python", "python2", "python3", "node", "deno", "bun", "perl", "ruby",
  "awk", "gawk", "mawk", "nawk", "env", "xargs",
]);

function executable(value: string): string {
  const name = value.trim().replace(/^(['"])(.*)\1$/u, "$2").replaceAll("\\", "/").split("/").at(-1)?.toLowerCase().replace(/\.(exe|cmd|bat|com)$/u, "") ?? "";
  if (/^python[23]\.\d+$/u.test(name)) return name.split(".")[0];
  return name;
}
function hasOutsidePath(args: string[]): boolean {
  return args.some((arg) => {
    const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : arg;
    const unquoted = value.trim().replace(/^(['"])(.*)\1$/u, "$2");
    return /(^|[\\/])\.\.([\\/]|$)/u.test(unquoted) || /^([a-zA-Z]:[\\/]|[\\/]{1,2}|~(?:[\\/]|$))/u.test(unquoted);
  });
}

function containsShellSyntax(command: string): boolean {
  return /(?:&&|\|\||[|;<>`]|\$\(|\r|\n)/u.test(command);
}

function gitRisk(args: string[]): AgentRisk {
  const lower = args.map((arg) => arg.toLowerCase());
  let index = 0;
  let unsafeGlobalFlag = false;
  while (index < lower.length && lower[index].startsWith("-")) {
    const original = args[index];
    const arg = lower[index];
    if (arg === "--") { index += 1; break; }
    if (/^--(?:exec-path|upload-pack)(?:=|$)/u.test(arg)) return "DANGEROUS";
    if (original === "-c" || original.startsWith("-c=")) {
      const assignment = original === "-c" ? lower[index + 1] ?? "" : arg.slice(3);
      if (/^(?:alias\.|core\.(?:sshcommand|fsmonitor)|uploadpack|remote\.origin\.uploadpack)=/u.test(assignment) || assignment.split("=").slice(1).join("=").trimStart().startsWith("!")) return "DANGEROUS";
      unsafeGlobalFlag = true;
      index += original === "-c" ? 2 : 1;
      continue;
    }
    if (original === "-C" || ["--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"].includes(arg)) { index += 2; continue; }
    if (original.startsWith("-C") || /^--(?:git-dir|work-tree|namespace|super-prefix|config-env)=/u.test(arg)) { index += 1; continue; }
    if (["-p", "--paginate", "--no-pager", "--bare", "--no-replace-objects", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs", "--no-optional-locks", "--no-lazy-fetch"].includes(arg)) { index += 1; continue; }
    unsafeGlobalFlag = true;
    index += 1;
  }
  const subcommand = lower[index] ?? "";
  const rest = args.slice(index + 1);
  if (["reset", "clean"].includes(subcommand)) return "DANGEROUS";
  if (subcommand === "push") {
    const forced = rest.some((arg) => {
      const flag = arg.toLowerCase();
      return flag === "--force" || flag === "-f" || flag === "--force-with-lease" || flag.startsWith("--force-with-lease=") || flag === "--force-if-includes" || (/^-[^-].*f/u.test(flag)) || (!flag.startsWith("-") && flag.startsWith("+"));
    });
    return forced ? "DANGEROUS" : "MODERATE";
  }
  if (["status", "diff", "log", "show"].includes(subcommand)) return unsafeGlobalFlag ? "MODERATE" : "SAFE";
  return "MODERATE";
}

export function analyzeCommandRisk(command: string, args: string[]): { risk: AgentRisk; reason: string; outsideWorkspace: boolean } {
  const trimmed = command.trim();
  const name = executable(command);
  const lowerArgs = args.map((arg) => arg.toLowerCase());
  const outsideWorkspace = hasOutsidePath(args);
  if (containsShellSyntax(trimmed) || /(^|\s)[A-Za-z_][A-Za-z0-9_]*=/u.test(trimmed)) return { risk: "DANGEROUS", reason: "Command contains shell syntax or an embedded command", outsideWorkspace };
  if (/(^|[\\/])\.\.([\\/]|$)/u.test(trimmed.replaceAll("\\", "/"))) return { risk: "DANGEROUS", reason: "Executable path contains traversal", outsideWorkspace };
  if (outsideWorkspace) return { risk: "DANGEROUS", reason: "Command contains an explicit path outside the workspace", outsideWorkspace };
  if (DANGEROUS.has(name) || name.startsWith("mkfs.")) return { risk: "DANGEROUS", reason: `${name} can remove, transfer, or alter data`, outsideWorkspace };
  if (INTERPRETERS.has(name)) return { risk: "DANGEROUS", reason: `${name} can execute opaque code that cannot be safely classified`, outsideWorkspace };
  if (name === "find") {
    const dangerous = lowerArgs.some((arg) => ["-exec", "-execdir", "-delete", "-ok", "-okdir"].includes(arg.split("=")[0]));
    return { risk: dangerous ? "DANGEROUS" : "MODERATE", reason: dangerous ? "find can execute commands or delete files" : "find is classified conservatively", outsideWorkspace };
  }
  if (name === "git") {
    const risk = gitRisk(args);
    return { risk, reason: risk === "SAFE" ? "Read-only Git command" : risk === "DANGEROUS" ? "Destructive or executable Git command" : "Git command can modify local or remote state", outsideWorkspace };
  }
  if ((name === "npm" && lowerArgs[0] === "install") || (name === "cargo" && lowerArgs[0] === "add") || (name === "git" && lowerArgs[0] === "add") || FORMATTERS.has(name)) {
    return { risk: "MODERATE", reason: "Command can modify workspace files or dependencies", outsideWorkspace };
  }
  if (SAFE.has(name)) return { risk: "SAFE", reason: "Read-only inspection command", outsideWorkspace };
  if (name === "npm" && (lowerArgs[0] === "test" || (lowerArgs[0] === "run" && ["build", "test", "lint", "typecheck", "check"].includes(lowerArgs[1] ?? "")))) return { risk: "SAFE", reason: "Project verification command", outsideWorkspace };
  if (name === "cargo" && ["test", "check", "clippy", "build"].includes(lowerArgs[0] ?? "")) return { risk: "SAFE", reason: "Rust verification command", outsideWorkspace };
  return { risk: "MODERATE", reason: "Unknown command is classified conservatively", outsideWorkspace };
}
