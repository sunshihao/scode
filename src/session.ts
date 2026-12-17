import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { errnoCode } from "./paths.ts";
import { addUsage, EMPTY_USAGE, type MessageParam, type Usage } from "./types.ts";
import { estimateCostUsd } from "./models.ts";

export type SessionMeta = {
  sessionId: string;
  cwd: string;
  model: string;
  createdAt: string;
  version: 1;
};

type MessageRecord = { type: "message"; ts: number; message: MessageParam };
type CompactRecord = {
  type: "compact";
  ts: number;
  messages: MessageParam[];
  summary?: string;
  preTokens?: number;
  postTokens?: number;
};
type UsageRecord = { type: "usage"; ts: number; usage: Usage; model: string };
type MetaRecord = SessionMeta & { type: "meta" };

export type SessionStoreOptions = {
  configDir?: string;
};

export function getConfigDir(configDir?: string): string {
  return configDir ?? process.env.CCPRI_CONFIG_DIR ?? path.join(os.homedir(), ".ccpri");
}

export function projectSlug(cwd: string): string {
  const resolved = path.resolve(cwd);
  const readable =
    resolved
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(-40) || "root";
  const hash = createHash("sha1").update(resolved).digest("hex").slice(0, 8);
  return `${readable}-${hash}`;
}

export function projectDirForCwd(cwd: string, configDir?: string): string {
  return path.join(getConfigDir(configDir), "projects", projectSlug(cwd));
}

function isMessageParam(value: unknown): value is MessageParam {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as { role?: unknown; content?: unknown };
  return (
    (obj.role === "user" || obj.role === "assistant") &&
    (typeof obj.content === "string" || Array.isArray(obj.content))
  );
}

function isUsage(value: unknown): value is Usage {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.inputTokens === "number" &&
    typeof obj.outputTokens === "number" &&
    typeof obj.cacheCreationInputTokens === "number" &&
    typeof obj.cacheReadInputTokens === "number"
  );
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export class SessionStore {
  readonly id: string;
  readonly filePath: string;
  meta: SessionMeta;
  history: MessageParam[];
  usageByModel: Map<string, Usage>;
  /** Non-fatal problems encountered while loading a transcript. */
  warnings: string[];

  private constructor(args: {
    id: string;
    filePath: string;
    meta: SessionMeta;
    history: MessageParam[];
    usageByModel: Map<string, Usage>;
    warnings: string[];
  }) {
    this.id = args.id;
    this.filePath = args.filePath;
    this.meta = args.meta;
    this.history = args.history;
    this.usageByModel = args.usageByModel;
    this.warnings = args.warnings;
  }

  static async create(options: {
    cwd: string;
    model: string;
    configDir?: string;
    sessionId?: string;
  }): Promise<SessionStore> {
    const cwd = path.resolve(options.cwd);
    const id = options.sessionId ?? randomUUID();
    const dir = projectDirForCwd(cwd, options.configDir);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, `${id}.jsonl`);
    const meta: SessionMeta = {
      sessionId: id,
      cwd,
      model: options.model,
      createdAt: new Date().toISOString(),
      version: 1,
    };
    const record: MetaRecord = { type: "meta", ...meta };
    await fs.appendFile(filePath, JSON.stringify(record) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    return new SessionStore({
      id,
      filePath,
      meta,
      history: [],
      usageByModel: new Map(),
      warnings: [],
    });
  }

  /** Append a canonical conversation message and mirror it into history. */
  async appendMessage(message: MessageParam): Promise<void> {
    this.history.push(message);
    const record: MessageRecord = { type: "message", ts: Date.now(), message };
    await fs.appendFile(this.filePath, JSON.stringify(record) + "\n", "utf8");
  }

  /** Replace history after compaction and persist a replayable snapshot. */
  async appendCompact(
    messages: MessageParam[],
    meta?: { summary?: string; preTokens?: number; postTokens?: number },
  ): Promise<void> {
    this.history = [...messages];
    const record: CompactRecord = {
      type: "compact",
      ts: Date.now(),
      messages,
      ...(meta?.summary !== undefined ? { summary: meta.summary } : {}),
      ...(meta?.preTokens !== undefined ? { preTokens: meta.preTokens } : {}),
      ...(meta?.postTokens !== undefined ? { postTokens: meta.postTokens } : {}),
    };
    await fs.appendFile(this.filePath, JSON.stringify(record) + "\n", "utf8");
  }

  async appendUsage(usage: Usage, model: string): Promise<void> {
    const previous = this.usageByModel.get(model) ?? EMPTY_USAGE;
    this.usageByModel.set(model, addUsage(previous, usage));
    const record: UsageRecord = { type: "usage", ts: Date.now(), usage, model };
    await fs.appendFile(this.filePath, JSON.stringify(record) + "\n", "utf8");
  }

  totalUsage(): Usage {
    let total = EMPTY_USAGE;
    for (const usage of this.usageByModel.values()) total = addUsage(total, usage);
    return total;
  }

  totalCostUsd(): number | null {
    let total = 0;
    let known = true;
    for (const [model, usage] of this.usageByModel) {
      const cost = estimateCostUsd(model, usage);
      if (cost === null) known = false;
      else total += cost;
    }
    return known ? total : null;
  }

  /** Load a session by id, filename, or path. */
  static async load(
    cwd: string,
    identifier: string,
    options: SessionStoreOptions = {},
  ): Promise<SessionStore> {
    const resolvedCwd = path.resolve(cwd);
    const candidates: string[] = [];
    const looksLikePath =
      identifier.endsWith(".jsonl") ||
      identifier.includes("/") ||
      identifier.includes(path.sep) ||
      path.isAbsolute(identifier);
    if (looksLikePath) {
      candidates.push(path.resolve(resolvedCwd, identifier));
    } else if (/^[A-Za-z0-9._-]+$/.test(identifier)) {
      candidates.push(path.join(projectDirForCwd(resolvedCwd, options.configDir), `${identifier}.jsonl`));
      // Fall back to searching every project directory by session id.
      const projectsRoot = path.join(getConfigDir(options.configDir), "projects");
      try {
        const slugs = await fs.readdir(projectsRoot, { withFileTypes: true });
        for (const entry of slugs) {
          if (!entry.isDirectory()) continue;
          const candidate = path.join(projectsRoot, entry.name, `${identifier}.jsonl`);
          if (!candidates.includes(candidate)) candidates.push(candidate);
        }
      } catch {
        // no projects directory yet
      }
    } else {
      throw new Error(`Invalid session identifier: ${identifier}`);
    }

    for (const candidate of candidates) {
      if (await fileExists(candidate)) {
        return SessionStore.loadFile(candidate, resolvedCwd);
      }
    }
    throw new Error(`Session not found: ${identifier}`);
  }

  /** Load the most recently modified session for a working directory. */
  static async latest(cwd: string, options: SessionStoreOptions = {}): Promise<SessionStore> {
    const dir = projectDirForCwd(cwd, options.configDir);
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") {
        throw new Error(`No previous sessions found for ${path.resolve(cwd)}`);
      }
      throw error;
    }
    const jsonl = names.filter((name) => name.endsWith(".jsonl"));
    if (jsonl.length === 0) {
      throw new Error(`No previous sessions found for ${path.resolve(cwd)}`);
    }
    const withTimes = await Promise.all(
      jsonl.map(async (name) => {
        const full = path.join(dir, name);
        const stat = await fs.stat(full);
        return { full, mtimeMs: stat.mtimeMs };
      }),
    );
    withTimes.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return SessionStore.loadFile(withTimes[0]!.full, path.resolve(cwd));
  }

  private static async loadFile(filePath: string, fallbackCwd: string): Promise<SessionStore> {
    const text = await fs.readFile(filePath, "utf8");
    const warnings: string[] = [];
    let meta: SessionMeta | undefined;
    let history: MessageParam[] = [];
    const usageByModel = new Map<string, Usage>();
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!;
      if (line.trim() === "") continue;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        warnings.push(`Skipped malformed transcript line ${index + 1}`);
        continue;
      }
      if (typeof record !== "object" || record === null) continue;
      const type = (record as { type?: unknown }).type;
      if (type === "meta") {
        const raw = record as Partial<MetaRecord>;
        if (typeof raw.sessionId === "string" && typeof raw.cwd === "string") {
          meta = {
            sessionId: raw.sessionId,
            cwd: raw.cwd,
            model: typeof raw.model === "string" ? raw.model : "unknown",
            createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date(0).toISOString(),
            version: 1,
          };
        }
      } else if (type === "message") {
        const message = (record as { message?: unknown }).message;
        if (isMessageParam(message)) history.push(message);
        else warnings.push(`Skipped invalid message on line ${index + 1}`);
      } else if (type === "compact") {
        const messages = (record as { messages?: unknown }).messages;
        if (Array.isArray(messages) && messages.every(isMessageParam)) {
          history = [...messages];
        } else {
          warnings.push(`Skipped invalid compact snapshot on line ${index + 1}`);
        }
      } else if (type === "usage") {
        const raw = record as { usage?: unknown; model?: unknown };
        if (isUsage(raw.usage) && typeof raw.model === "string") {
          usageByModel.set(
            raw.model,
            addUsage(usageByModel.get(raw.model) ?? EMPTY_USAGE, raw.usage),
          );
        }
      }
    }
    const idFromFile = path.basename(filePath, ".jsonl");
    const effectiveMeta: SessionMeta = meta ?? {
      sessionId: idFromFile,
      cwd: fallbackCwd,
      model: "unknown",
      createdAt: new Date(0).toISOString(),
      version: 1,
    };
    return new SessionStore({
      id: effectiveMeta.sessionId,
      filePath,
      meta: effectiveMeta,
      history,
      usageByModel,
      warnings,
    });
  }
}
