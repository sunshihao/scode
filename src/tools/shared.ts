import * as fs from "node:fs/promises";
import type { Stats } from "node:fs";
import { canonicalPathForPermission, displayPath, errnoCode, errorMessage, isWithin, resolvePath } from "../paths.ts";
import type { PermissionCheck } from "../types.ts";
import type { ToolContext } from "./types.ts";

export async function statOrNull(absPath: string): Promise<Stats | null> {
  try {
    return await fs.stat(absPath);
  } catch (error) {
    if (errnoCode(error) === "ENOENT" || errnoCode(error) === "ENOTDIR") {
      return null;
    }
    throw error;
  }
}

export function recordFileState(ctx: ToolContext, absPath: string, stat: Stats): void {
  ctx.fileState.set(absPath, { mtimeMs: stat.mtimeMs, size: stat.size });
}

/**
 * Enforce the Read-before-Edit/Write rule and detect files changed since read.
 * Returns null when it is safe to proceed, otherwise a model-facing error.
 */
export async function checkFileReadState(
  ctx: ToolContext,
  absPath: string,
  verb: "edit" | "overwrite",
): Promise<string | null> {
  const stat = await statOrNull(absPath);
  if (stat === null) return null; // new file
  const known = ctx.fileState.get(absPath);
  if (!known) {
    return `File has not been read yet. Read ${displayPath(ctx.cwd, absPath)} before trying to ${verb} it.`;
  }
  if (known.mtimeMs !== stat.mtimeMs || known.size !== stat.size) {
    return `File has been modified since it was last read: ${displayPath(ctx.cwd, absPath)}. Read it again before trying to ${verb} it.`;
  }
  return null;
}

export async function canonicalCwd(cwd: string): Promise<string> {
  try {
    return await fs.realpath(cwd);
  } catch {
    return cwd;
  }
}

/** Canonical absolute path used for rule matching and containment checks. */
export async function canonicalToolPath(ctx: ToolContext, inputPath: string): Promise<{ abs: string; real: string; insideCwd: boolean }> {
  const abs = resolvePath(ctx.cwd, inputPath);
  const real = await canonicalPathForPermission(abs);
  const cwdReal = await canonicalCwd(ctx.cwd);
  return { abs, real, insideCwd: isWithin(cwdReal, real) };
}

/** Rule subject for file tools: cwd-relative real path inside, absolute outside. */
export async function filePermissionSubject(ctx: ToolContext, inputPath: string): Promise<string> {
  const { real, insideCwd } = await canonicalToolPath(ctx, inputPath);
  if (!insideCwd) return real;
  const cwdReal = await canonicalCwd(ctx.cwd);
  return displayPath(cwdReal, real);
}

export async function readPermissionForPath(ctx: ToolContext, inputPath: string): Promise<PermissionCheck> {
  const { insideCwd, real } = await canonicalToolPath(ctx, inputPath);
  if (insideCwd) return { behavior: "allow" };
  return {
    behavior: "ask",
    message: `Read outside the working directory: ${real}`,
  };
}

export async function writePermissionForPath(
  ctx: ToolContext,
  inputPath: string,
  action: "edit" | "write",
): Promise<PermissionCheck> {
  const { insideCwd, real } = await canonicalToolPath(ctx, inputPath);
  if (insideCwd && ctx.permissionMode === "acceptEdits") {
    return { behavior: "allow" };
  }
  if (insideCwd) {
    return {
      behavior: "ask",
      message: `${action === "edit" ? "Edit" : "Write"} file: ${displayPath(ctx.cwd, real)}`,
    };
  }
  return {
    behavior: "ask",
    message: `${action === "edit" ? "Edit" : "Write"} file outside the working directory: ${real}`,
  };
}

export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head;
  const omitted = text.length - head - tail;
  return (
    text.slice(0, head) +
    `\n... [${omitted} characters omitted] ...\n` +
    text.slice(text.length - tail)
  );
}

export function safeErrorMessage(error: unknown): string {
  return errorMessage(error);
}
