import type { PermissionMode } from "../types.ts";
import type { Tool } from "./types.ts";
import { ReadTool } from "./read.ts";
import { WriteTool } from "./write.ts";
import { EditTool } from "./edit.ts";
import { GlobTool } from "./glob.ts";
import { GrepTool } from "./grep.ts";
import { BashTool } from "./bash.ts";

/** Stable ordering keeps the tool prefix cacheable across requests. */
export const allTools: Tool[] = [
  ReadTool,
  WriteTool,
  EditTool,
  GlobTool,
  GrepTool,
  BashTool,
] as unknown as Tool[];

export function getToolsForMode(mode: PermissionMode, tools: Tool[] = allTools): Tool[] {
  if (mode === "plan") return tools.filter((tool) => tool.readOnly);
  return tools;
}

export function findTool(name: string, tools: Tool[] = allTools): Tool | undefined {
  return tools.find((tool) => tool.name === name);
}

export function toApiTools(tools: Tool[]) {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
    eager_input_streaming: true,
  }));
}
