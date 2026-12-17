import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { errnoCode } from "./paths.ts";
import type { PermissionMode } from "./types.ts";

const MAX_INSTRUCTION_FILE_CHARS = 20_000;
const MAX_TOTAL_INSTRUCTION_CHARS = 40_000;

const DEFAULT_CORE_PROMPT = `You are ccpri, a minimal coding agent running in the user's terminal. You help the user understand, modify, and test code in the working directory using your tools.

Working principles:
- Inspect before acting. Use Read to examine files and Glob/Grep to locate code; do not guess file contents.
- Prefer the dedicated tools over shell commands: Read instead of cat/head/tail, Glob instead of find/ls, Grep instead of grep/rg, Edit instead of sed/perl, Write instead of cat heredocs.
- You must Read an existing file before modifying or overwriting it. For small changes use Edit with an exact, unique old_string copied from the file (without line-number prefixes). Use Write for new files or full rewrites.
- When several tools are independent, issue them together in one response; read-only tools may run in parallel.
- Use Bash for builds, tests, git inspection, and other commands. Quote paths, avoid interactive commands, and never commit or push unless the user asks.
- Ask before destructive or irreversible actions when there is any doubt.
- Keep responses concise and concrete. Refer to files by path. When finished, summarize what changed and what you verified (tests passed or failed). If something is blocked, say exactly what is blocked and what you tried.
- Never claim a command or test succeeded unless you ran it and saw the result.`;

function platformLabel(platform: NodeJS.Platform): string {
  switch (platform) {
    case "darwin":
      return "macOS (darwin)";
    case "win32":
      return "Windows (win32)";
    case "linux":
      return "Linux";
    default:
      return platform;
  }
}

function todayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Read CLAUDE.md/.ccpri/CLAUDE.md from cwd up to the filesystem root. */
export async function loadProjectInstructions(cwd: string): Promise<string> {
  const dirs: string[] = [];
  let current = path.resolve(cwd);
  while (true) {
    dirs.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  // Root-most first so instructions nearer the working directory come last.
  dirs.reverse();
  const seen = new Set<string>();
  const sections: string[] = [];
  let totalChars = 0;
  for (const dir of dirs) {
    for (const candidate of [
      path.join(dir, "CLAUDE.md"),
      path.join(dir, ".ccpri", "CLAUDE.md"),
    ]) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      let content: string;
      try {
        content = await fs.readFile(candidate, "utf8");
      } catch (error) {
        if (errnoCode(error) === "ENOENT" || errnoCode(error) === "ENOTDIR") continue;
        continue;
      }
      if (content.trim() === "") continue;
      let clipped = content;
      if (clipped.length > MAX_INSTRUCTION_FILE_CHARS) {
        clipped =
          clipped.slice(0, MAX_INSTRUCTION_FILE_CHARS) +
          "\n... [instruction file truncated]";
      }
      const remaining = MAX_TOTAL_INSTRUCTION_CHARS - totalChars;
      if (remaining <= 0) break;
      if (clipped.length > remaining) {
        clipped = clipped.slice(0, remaining) + "\n... [truncated]";
      }
      totalChars += clipped.length;
      const relative = path.relative(cwd, candidate);
      const label = relative === "" || relative.startsWith("..") ? candidate : relative;
      sections.push(`## ${label}\n\n${clipped.trim()}`);
    }
  }
  if (sections.length === 0) return "";
  return (
    "# Project instructions\n\n" +
    "The user supplied the following project instructions (CLAUDE.md). Follow them " +
    "unless they conflict with higher-priority instructions or safety rules.\n\n" +
    sections.join("\n\n")
  );
}

export type BuildSystemPromptOptions = {
  cwd: string;
  model: string;
  permissionMode: PermissionMode;
  projectInstructions?: string;
  customSystemPrompt?: string;
  appendSystemPrompt?: string;
  /** Override "today" for deterministic tests. */
  date?: string;
  homeDir?: string;
};

export function buildSystemPrompt(options: BuildSystemPromptOptions): string {
  const core = options.customSystemPrompt?.trim()
    ? options.customSystemPrompt.trim()
    : DEFAULT_CORE_PROMPT;
  const home = options.homeDir ?? os.homedir();
  const parts: string[] = [core];

  const envLines = [
    "# Environment",
    `- Working directory: ${options.cwd}`,
    `- Home directory: ${home}`,
    `- Platform: ${platformLabel(process.platform)}`,
    `- Shell: ${path.basename(process.env.SHELL ?? "bash")}`,
    `- Date: ${options.date ?? todayIso()}`,
    `- Model: ${options.model}`,
    `- Permission mode: ${options.permissionMode}`,
  ];
  parts.push(envLines.join("\n"));

  if (options.permissionMode === "plan") {
    parts.push(
      "# Plan mode\nYou are in read-only plan mode. Only Read, Glob, and Grep are available. Investigate the codebase and present a concrete plan. Do not attempt to edit files or run shell commands.",
    );
  }

  if (options.projectInstructions?.trim()) {
    parts.push(options.projectInstructions.trim());
  }
  if (options.appendSystemPrompt?.trim()) {
    parts.push(options.appendSystemPrompt.trim());
  }
  return parts.join("\n\n");
}
