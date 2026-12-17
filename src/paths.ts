import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

/** Expand a leading `~` and resolve relative paths against `cwd`. */
export function resolvePath(cwd: string, inputPath: string): string {
  let p = inputPath;
  if (p === "~") p = os.homedir();
  else if (p.startsWith("~/")) p = path.join(os.homedir(), p.slice(2));
  return path.resolve(cwd, p);
}

export function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

/** True when `target` equals or is inside `root` (both should be absolute). */
export function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return (
    rel === "" ||
    (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel))
  );
}

/** Path shown to the model/user: cwd-relative inside the project, absolute outside. */
export function displayPath(cwd: string, absPath: string): string {
  return isWithin(cwd, absPath) ? toPosix(path.relative(cwd, absPath)) || "." : absPath;
}

async function realpathOrNull(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p);
  } catch {
    return null;
  }
}

/**
 * Resolve symlinks for permission checks even when the target does not exist
 * yet: canonicalize the nearest existing ancestor and append the remaining
 * segments. This prevents a symlinked directory inside the workspace from
 * silently redirecting a write outside of it.
 */
export async function canonicalPathForPermission(
  absPath: string,
): Promise<string> {
  const direct = await realpathOrNull(absPath);
  if (direct !== null) return direct;

  const missing: string[] = [];
  let current = absPath;
  while (true) {
    const parent = path.dirname(current);
    const base = path.basename(current);
    missing.unshift(base);
    if (parent === current) break;
    const realParent = await realpathOrNull(parent);
    if (realParent !== null) {
      return path.join(realParent, ...missing);
    }
    current = parent;
  }
  return absPath;
}

export function errnoCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
