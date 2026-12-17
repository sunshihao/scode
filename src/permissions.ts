import { globToRegExp } from "./tools/globMatch.ts";
import type { FileState, Tool, ToolContext } from "./tools/types.ts";
import type {
  PermissionCheck,
  PermissionMode,
  PermissionRequest,
} from "./types.ts";

export type ParsedRule = {
  raw: string;
  tool: string;
  subject?: string;
};

/** Parse `Tool` or `Tool(subject)`; returns null for malformed rules. */
export function parseRule(rule: string): ParsedRule | null {
  const trimmed = rule.trim();
  if (trimmed === "") return null;
  const open = trimmed.indexOf("(");
  if (open === -1) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(trimmed)) return null;
    return { raw: trimmed, tool: trimmed };
  }
  if (!trimmed.endsWith(")")) return null;
  const tool = trimmed.slice(0, open).trim();
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(tool)) return null;
  const subject = trimmed.slice(open + 1, -1);
  return { raw: trimmed, tool, subject };
}

/**
 * Split a rule list on commas or whitespace outside parentheses. Parentheses
 * inside a Bash command (e.g. `Bash(echo $(date))`) are balanced first.
 */
export function parseRuleList(input: string | undefined | null): string[] {
  if (!input) return [];
  const rules: string[] = [];
  let depth = 0;
  let current = "";
  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed !== "") rules.push(trimmed);
    current = "";
  };
  for (const ch of input) {
    if (ch === "(") {
      depth++;
      current += ch;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (depth === 0 && (ch === "," || /\s/.test(ch))) {
      flush();
    } else {
      current += ch;
    }
  }
  flush();
  return rules;
}

function wildcardMatch(pattern: string, value: string): boolean {
  if (!pattern.includes("*") && !pattern.includes("?")) return pattern === value;
  try {
    return globToRegExp(pattern).test(value);
  } catch {
    return pattern === value;
  }
}

export function matchRuleSubject(
  rule: ParsedRule,
  toolName: string,
  subject: string,
): boolean {
  if (rule.tool !== toolName) return false;
  if (rule.subject === undefined) return true;
  const pattern = rule.subject;
  if (pattern === "*") return true;
  if (toolName === "Bash") {
    // Claude Code style prefix rule: `Bash(npm test:*)`.
    if (pattern.endsWith(":*")) {
      const prefix = pattern.slice(0, -2).trimEnd();
      return (
        prefix === "" ||
        subject === prefix ||
        subject.startsWith(prefix + " ") ||
        subject.startsWith(prefix + "\t") ||
        subject.startsWith(prefix + "\n")
      );
    }
    return wildcardMatch(pattern, subject);
  }
  return wildcardMatch(pattern, subject);
}

export type PermissionEvaluation = {
  decision: "allow" | "ask" | "deny";
  message: string;
  subject: string;
  /** Rule remembered when the user chooses "always allow". */
  rule: string;
  request?: PermissionRequest;
};

export class PermissionManager {
  mode: PermissionMode;
  private allowRules: string[];
  private denyRules: string[];

  constructor(options: {
    mode?: PermissionMode;
    allowRules?: string[];
    denyRules?: string[];
  } = {}) {
    this.mode = options.mode ?? "default";
    this.allowRules = [...(options.allowRules ?? [])];
    this.denyRules = [...(options.denyRules ?? [])];
  }

  addAllowRule(rule: string): void {
    if (!this.allowRules.includes(rule)) this.allowRules.push(rule);
  }

  addDenyRule(rule: string): void {
    if (!this.denyRules.includes(rule)) this.denyRules.push(rule);
  }

  listAllowRules(): readonly string[] {
    return this.allowRules;
  }

  listDenyRules(): readonly string[] {
    return this.denyRules;
  }

  private findRule(rules: string[], toolName: string, subject: string): ParsedRule | null {
    for (const raw of rules) {
      const parsed = parseRule(raw);
      if (parsed && matchRuleSubject(parsed, toolName, subject)) return parsed;
    }
    return null;
  }

  async evaluate(
    tool: Tool<Record<string, unknown>>,
    input: Record<string, unknown>,
    baseCtx: { cwd: string; signal: AbortSignal; fileState: FileState },
  ): Promise<PermissionEvaluation> {
    const toolCtx: ToolContext = {
      ...baseCtx,
      permissionMode: this.mode,
    };
    const subject = tool.permissionSubject
      ? await tool.permissionSubject(input, toolCtx)
      : "";
    const rule = subject === "" ? tool.name : `${tool.name}(${subject})`;
    const toolMessage = tool.permissionMessage
      ? await tool.permissionMessage(input, toolCtx)
      : `Use tool ${tool.name}`;

    const denied = this.findRule(this.denyRules, tool.name, subject);
    if (denied) {
      return {
        decision: "deny",
        message: `Permission denied by rule: ${denied.raw}`,
        subject,
        rule,
      };
    }

    if (this.mode === "bypassPermissions") {
      return { decision: "allow", message: "", subject, rule };
    }

    if (this.mode === "plan" && !tool.readOnly) {
      return {
        decision: "deny",
        message: `Plan mode: ${tool.name} is disabled because it is not read-only. Use read-only tools to investigate and present a plan.`,
        subject,
        rule,
      };
    }

    const allowed = this.findRule(this.allowRules, tool.name, subject);
    if (allowed) {
      return { decision: "allow", message: "", subject, rule };
    }

    let check: PermissionCheck;
    try {
      check = await tool.checkPermissions(input, toolCtx);
    } catch (error) {
      return {
        decision: "deny",
        message: `Permission check failed for ${tool.name}: ${error instanceof Error ? error.message : String(error)}`,
        subject,
        rule,
      };
    }

    if (check.behavior === "allow") {
      return { decision: "allow", message: "", subject, rule };
    }
    if (check.behavior === "deny") {
      return { decision: "deny", message: check.message, subject, rule };
    }
    const message = check.message ?? toolMessage;
    return {
      decision: "ask",
      message,
      subject,
      rule,
      request: {
        toolName: tool.name,
        input,
        message,
        rule,
        signal: baseCtx.signal,
      },
    };
  }
}
