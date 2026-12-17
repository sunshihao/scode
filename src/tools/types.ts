import type { PermissionCheck, PermissionMode } from "../types.ts";
import type { ToolInputSchema } from "./schema.ts";

export type FileReadRecord = {
  mtimeMs: number;
  size: number;
};

/** Shared per-session cache of files the model has read (or written). */
export type FileState = Map<string, FileReadRecord>;

export type ToolContext = {
  cwd: string;
  signal: AbortSignal;
  fileState: FileState;
  /** Current permission mode, read from the shared PermissionManager per call. */
  permissionMode: PermissionMode;
};

export type ToolResult = {
  /** Content sent back to the model as the tool_result. */
  content: string;
  /** Marks the tool_result as an error. */
  isError?: boolean;
  /** Short human-facing summary; defaults to `content`. */
  display?: string;
};

export type Tool<I extends object = Record<string, unknown>> = {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  /** Read-only tools may run concurrently and are allowed in plan mode. */
  readOnly: boolean;
  destructive: boolean;
  checkPermissions(
    input: I,
    ctx: ToolContext,
  ): Promise<PermissionCheck> | PermissionCheck;
  call(input: I, ctx: ToolContext): Promise<ToolResult>;
  /** One-line argument summary shown next to the tool name, e.g. `src/a.ts`. */
  summary(input: I): string;
  /** Subject matched by permission rules like `Edit(src/a.ts)`. */
  permissionSubject?(
    input: I,
    ctx: ToolContext,
  ): Promise<string> | string;
  /** One-line description used in permission prompts. */
  permissionMessage?(input: I, ctx: ToolContext): string | Promise<string>;
};

export type ToolDef<I extends object> = Omit<
  Tool<I>,
  "readOnly" | "destructive" | "checkPermissions" | "summary"
> &
  Partial<
    Pick<Tool<I>, "readOnly" | "destructive" | "checkPermissions" | "summary">
  >;

/**
 * Build a Tool with fail-closed defaults: tools ask for permission, are not
 * read-only, and are treated as destructive unless they opt out.
 */
export function buildTool<I extends object>(def: ToolDef<I>): Tool<I> {
  return {
    readOnly: false,
    destructive: true,
    checkPermissions: () => ({ behavior: "ask" }),
    summary: () => "",
    ...def,
  };
}
