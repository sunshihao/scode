import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import test from "node:test";
import type { CallModel } from "../src/api/model.ts";
import { PermissionManager } from "../src/permissions.ts";
import { query, type CompactFn, type QueryParams } from "../src/query.ts";
import { ReadTool } from "../src/tools/read.ts";
import { buildTool, type Tool } from "../src/tools/types.ts";
import type {
  MessageParam,
  QueryEvent,
  Terminal,
  ToolResultBlockParam,
} from "../src/types.ts";
import {
  apiError,
  badRequestError,
  makeTempDir,
  scriptedCallModel,
  toolUseBlock,
  usageOf,
  writeFiles,
} from "./helpers.ts";

type TestTool = Tool<Record<string, unknown>>;

function testTool(options: {
  name: string;
  readOnly?: boolean;
  requiredText?: boolean;
  execute?: (input: Record<string, unknown>, ctx: { signal: AbortSignal; cwd: string }) => Promise<{ content: string; isError?: boolean }>;
  checkPermissions?: TestTool["checkPermissions"];
}): TestTool {
  return buildTool<Record<string, unknown>>({
    name: options.name,
    description: "test tool",
    inputSchema: options.requiredText
      ? {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
          additionalProperties: false,
        }
      : { type: "object", properties: { text: { type: "string" } }, additionalProperties: false },
    readOnly: options.readOnly ?? true,
    destructive: !(options.readOnly ?? true),
    summary: (input) => String(input.text ?? ""),
    checkPermissions: options.checkPermissions ?? (() => ({ behavior: "allow" })),
    call: async (input, ctx) => {
      if (options.execute) return options.execute(input, ctx);
      return { content: `echo:${String(input.text ?? "")}` };
    },
  });
}

function baseParams(overrides: Partial<QueryParams>): QueryParams {
  const controller = overrides.signal ? undefined : new AbortController();
  return {
    messages: [{ role: "user", content: "hello" }],
    systemPrompt: "You are a test agent.",
    model: "test-model",
    maxTokens: 1000,
    contextWindow: 200_000,
    autoCompact: false,
    signal: controller?.signal ?? overrides.signal!,
    canUseTool: async () => ({ behavior: "allow" }),
    permissionManager: new PermissionManager({ mode: "bypassPermissions" }),
    cwd: process.cwd(),
    ...overrides,
  };
}

async function runQuery(
  params: QueryParams,
  onEvent?: (event: QueryEvent) => void,
): Promise<{ events: QueryEvent[]; terminal: Terminal }> {
  const events: QueryEvent[] = [];
  const generator = query(params);
  while (true) {
    const step = await generator.next();
    if (step.done) return { events, terminal: step.value };
    events.push(step.value);
    onEvent?.(step.value);
  }
}

function toolResults(events: QueryEvent[]): ToolResultBlockParam[] {
  const blocks: ToolResultBlockParam[] = [];
  for (const event of events) {
    if (event.type !== "message" || event.message.role !== "user") continue;
    if (!Array.isArray(event.message.content)) continue;
    for (const block of event.message.content) {
      if (block.type === "tool_result") blocks.push(block);
    }
  }
  return blocks;
}

function messageEvents(events: QueryEvent[]) {
  return events.filter(
    (event): event is Extract<QueryEvent, { type: "message" }> => event.type === "message",
  );
}

test("query streams text, emits canonical messages and returns completed", async () => {
  const { callModel, requests } = scriptedCallModel([
    {
      text: "Hello!",
      content: [
        { type: "thinking", thinking: "", signature: "opaque-sig" },
        { type: "text", text: "Hello!" },
      ],
      usage: { inputTokens: 20, outputTokens: 5 },
    },
  ]);
  const { events, terminal } = await runQuery(baseParams({ callModel }));
  assert.deepEqual(terminal, { reason: "completed" });
  assert.deepEqual(
    events.map((e) => e.type),
    ["stream_request_start", "text_delta", "usage", "message"],
  );
  assert.equal(events[1]!.type === "text_delta" ? events[1]!.text : "", "Hello!");
  const usageEvent = events.find((e) => e.type === "usage");
  assert.ok(usageEvent && usageEvent.type === "usage");
  assert.deepEqual(usageEvent.usage, usageOf(20, 5));
  assert.equal(usageEvent.source, "main");

  const assistant = messageEvents(events)[0]!.message;
  assert.equal(assistant.role, "assistant");
  assert.deepEqual(
    (assistant.content as Array<{ type: string }>).map((b) => b.type),
    ["thinking", "text"],
    "thinking blocks are preserved for API replay",
  );

  assert.equal(requests.length, 1);
  const request = requests[0]!;
  assert.equal(request.model, "test-model");
  assert.equal(request.system, "You are a test agent.");
  assert.equal(request.maxTokens, 1000);
  assert.equal(request.purpose, "main");
  assert.deepEqual(
    request.tools.map((t) => t.name),
    ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
  );
});

test("query executes a tool loop and feeds tool_result back to the model", async () => {
  const { dir, cleanup } = await makeTempDir();
  try {
    await writeFiles(dir, { "a.txt": "alpha\nbeta\n" });
    const { callModel, requests } = scriptedCallModel([
      {
        content: [toolUseBlock("toolu_read_1", "Read", { file_path: "a.txt" })],
        usage: { inputTokens: 10, outputTokens: 3 },
      },
      { text: "The file has two lines.", usage: { inputTokens: 30, outputTokens: 7 } },
    ]);
    const { events, terminal } = await runQuery(
      baseParams({
        callModel,
        cwd: dir,
        tools: [ReadTool as unknown as TestTool],
      }),
    );
    assert.deepEqual(terminal, { reason: "completed" });
    const msgs = messageEvents(events);
    assert.equal(msgs.length, 3);
    assert.equal(msgs[0]!.message.role, "assistant");
    assert.equal(msgs[1]!.message.role, "user");
    assert.equal(msgs[2]!.message.role, "assistant");

    const results = toolResults(events);
    assert.equal(results.length, 1);
    assert.equal(results[0]!.tool_use_id, "toolu_read_1");
    assert.equal(results[0]!.is_error, undefined);
    assert.match(String(results[0]!.content), /1→alpha/);
    assert.match(String(results[0]!.content), /2→beta/);

    assert.equal(requests.length, 2);
    const secondMessages = requests[1]!.messages;
    assert.equal(secondMessages.length, 3);
    assert.equal(secondMessages[1]!.role, "assistant");
    assert.equal(secondMessages[2]!.role, "user");
  } finally {
    await cleanup();
  }
});

test("query strips prior-turn thinking blocks but preserves current-turn thinking across tool rounds", async () => {
  const tool = testTool({ name: "Echo", readOnly: true });
  const { callModel, requests } = scriptedCallModel([
    {
      content: [
        { type: "thinking", thinking: "", signature: "current-turn-sig" },
        toolUseBlock("t1", "Echo", { text: "hi" }),
      ],
    },
    { text: "done" },
  ]);
  const { terminal } = await runQuery(
    baseParams({
      callModel,
      tools: [tool],
      messages: [
        { role: "user", content: "first question" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "", signature: "prior-sig" },
            { type: "text", text: "first answer" },
          ],
        } as unknown as MessageParam,
        { role: "user", content: "second question" },
      ],
    }),
  );
  assert.deepEqual(terminal, { reason: "completed" });
  // Prior-turn thinking was stripped before the first request.
  assert.equal(JSON.stringify(requests[0]!.messages).includes("prior-sig"), false);
  assert.match(JSON.stringify(requests[0]!.messages), /first answer/);
  // Current-turn thinking is kept for its tool_result follow-up.
  assert.equal(requests.length, 2);
  assert.equal(JSON.stringify(requests[1]!.messages).includes("current-turn-sig"), true);
  assert.equal(JSON.stringify(requests[1]!.messages).includes("prior-sig"), false);
});

test("read-only tools in a batch run concurrently and keep result order", async () => {
  let active = 0;
  let maxActive = 0;
  const makeSlow = (name: string, ms: number): TestTool =>
    testTool({
      name,
      readOnly: true,
      execute: async (input) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, ms));
        active--;
        return { content: `${name}:${String(input.text)}` };
      },
    });
  const { callModel } = scriptedCallModel([
    {
      content: [
        toolUseBlock("slow_a", "SlowA", { text: "a" }),
        toolUseBlock("slow_b", "SlowB", { text: "b" }),
      ],
    },
    { text: "done" },
  ]);
  const { events, terminal } = await runQuery(
    baseParams({
      callModel,
      tools: [makeSlow("SlowA", 80), makeSlow("SlowB", 10)],
    }),
  );
  assert.deepEqual(terminal, { reason: "completed" });
  assert.ok(maxActive >= 2, `expected concurrent execution, maxActive=${maxActive}`);
  const results = toolResults(events);
  assert.deepEqual(
    results.map((r) => [r.tool_use_id, r.content]),
    [
      ["slow_a", "SlowA:a"],
      ["slow_b", "SlowB:b"],
    ],
  );
});

test("write tools run serially even when read-only neighbors are concurrent", async () => {
  let active = 0;
  let maxActive = 0;
  let writeActiveAtStart = -1;
  const eventsLog: string[] = [];
  const makeSlow = (name: string, readOnly: boolean, ms: number): TestTool =>
    testTool({
      name,
      readOnly,
      execute: async (input) => {
        active++;
        maxActive = Math.max(maxActive, active);
        eventsLog.push(`${name}:start`);
        if (!readOnly) writeActiveAtStart = active;
        await new Promise((resolve) => setTimeout(resolve, ms));
        eventsLog.push(`${name}:end`);
        active--;
        return { content: `${name}:${String(input.text)}` };
      },
    });
  const { callModel } = scriptedCallModel([
    {
      content: [
        toolUseBlock("r1", "ReadA", { text: "1" }),
        toolUseBlock("r2", "ReadB", { text: "2" }),
        toolUseBlock("w1", "WriteA", { text: "3" }),
        toolUseBlock("w2", "WriteB", { text: "4" }),
      ],
    },
    { text: "done" },
  ]);
  const { events, terminal } = await runQuery(
    baseParams({
      callModel,
      tools: [
        makeSlow("ReadA", true, 20),
        makeSlow("ReadB", true, 20),
        makeSlow("WriteA", false, 20),
        makeSlow("WriteB", false, 20),
      ],
    }),
  );
  assert.deepEqual(terminal, { reason: "completed" });
  assert.equal(writeActiveAtStart, 1, "writes must not overlap other tools");
  assert.equal(maxActive, 2, "only the two read-only tools overlap");
  assert.ok(eventsLog.indexOf("WriteA:end") < eventsLog.indexOf("WriteB:start"));
  assert.ok(eventsLog.indexOf("ReadB:end") < eventsLog.indexOf("WriteA:start"));
  assert.deepEqual(toolResults(events).map((r) => r.tool_use_id), ["r1", "r2", "w1", "w2"]);
});

test("invalid input and unknown tools produce error results without running tools", async () => {
  let executed = 0;
  const tool = testTool({
    name: "NeedText",
    requiredText: true,
    execute: async () => {
      executed++;
      return { content: "ran" };
    },
  });
  const { callModel, requests } = scriptedCallModel([
    {
      content: [
        toolUseBlock("bad_input", "NeedText", {}),
        toolUseBlock("unknown", "NoSuchTool", {}),
        toolUseBlock("good", "NeedText", { text: "ok" }),
      ],
    },
    { text: "recovered" },
  ]);
  const { events, terminal } = await runQuery(baseParams({ callModel, tools: [tool] }));
  assert.deepEqual(terminal, { reason: "completed" });
  assert.equal(executed, 1);
  const results = toolResults(events);
  assert.equal(results.length, 3);
  assert.equal(results[0]!.is_error, true);
  assert.match(String(results[0]!.content), /Invalid input for NeedText/);
  assert.equal(results[1]!.is_error, true);
  assert.match(String(results[1]!.content), /Unknown tool: NoSuchTool/);
  assert.equal(results[2]!.is_error, undefined);
  assert.equal(requests.length, 2);
});

test("permission asks go through canUseTool; denial is returned to the model and remember adds a rule", async () => {
  const { dir, cleanup } = await makeTempDir();
  try {
    const { WriteTool } = await import("../src/tools/write.ts");
    const asked: Array<{ rule: string; message: string }> = [];
    const firstModel = scriptedCallModel([
      { content: [toolUseBlock("w1", "Write", { file_path: "a.txt", content: "x" })] },
      { text: "after denial" },
    ]);
    const permissionManager = new PermissionManager({ mode: "default" });
    const sharedFileState = new Map();
    const { events, terminal } = await runQuery(
      baseParams({
        callModel: firstModel.callModel,
        cwd: dir,
        permissionManager,
        fileState: sharedFileState,
        tools: [WriteTool as unknown as TestTool],
        canUseTool: async (request) => {
          asked.push({ rule: request.rule, message: request.message });
          return { behavior: "deny", message: "User said no." };
        },
      }),
    );
    assert.deepEqual(terminal, { reason: "completed" });
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.rule, "Write(a.txt)");
    const resultsDenied = toolResults(events);
    assert.equal(resultsDenied[0]!.is_error, true);
    assert.match(String(resultsDenied[0]!.content), /User said no/);
    await assert.rejects(() => fs.access(path.join(dir, "a.txt")));
    assert.equal(firstModel.requests.length, 2);

    // Second turn: canUseTool allows and remembers the exact rule.
    const secondModel = scriptedCallModel([
      { content: [toolUseBlock("w2", "Write", { file_path: "b.txt", content: "y" })] },
      { text: "finished" },
    ]);
    const second = await runQuery(
      baseParams({
        callModel: secondModel.callModel,
        cwd: dir,
        permissionManager,
        fileState: sharedFileState,
        tools: [WriteTool as unknown as TestTool],
        messages: [{ role: "user", content: "write b" }],
        canUseTool: async (request) => {
          asked.push({ rule: request.rule, message: request.message });
          return { behavior: "allow", remember: true };
        },
      }),
    );
    assert.deepEqual(second.terminal, { reason: "completed" });
    assert.equal(await fs.readFile(path.join(dir, "b.txt"), "utf8"), "y");
    assert.ok(permissionManager.listAllowRules().includes("Write(b.txt)"));
    assert.equal(secondModel.requests.length, 2);
    // The remembered rule is used on the next turn without asking again.
    const thirdModel = scriptedCallModel([
      { content: [toolUseBlock("w3", "Write", { file_path: "b.txt", content: "z" })] },
      { text: "again" },
    ]);
    const third = await runQuery(
      baseParams({
        callModel: thirdModel.callModel,
        cwd: dir,
        permissionManager,
        fileState: sharedFileState,
        tools: [WriteTool as unknown as TestTool],
        messages: [{ role: "user", content: "write b again" }],
        canUseTool: async () => {
          throw new Error("should not ask: rule was remembered");
        },
      }),
    );
    assert.deepEqual(third.terminal, { reason: "completed" });
    assert.equal(await fs.readFile(path.join(dir, "b.txt"), "utf8"), "z");
  } finally {
    await cleanup();
  }
});

test("maxTurns stops after the configured number of model requests and keeps tool results paired", async () => {
  const tool = testTool({ name: "Echo", readOnly: true });
  const { callModel, requests } = scriptedCallModel([
    { content: [toolUseBlock("t1", "Echo", { text: "a" })] },
    { content: [toolUseBlock("t2", "Echo", { text: "b" })] },
  ]);
  const { events, terminal } = await runQuery(
    baseParams({ callModel, tools: [tool], maxTurns: 1 }),
  );
  assert.deepEqual(terminal, { reason: "max_turns", turnCount: 2 });
  assert.equal(requests.length, 1);
  const results = toolResults(events);
  assert.equal(results.length, 1);
  assert.equal(results[0]!.tool_use_id, "t1");
  assert.ok(events.some((e) => e.type === "system" && /max turns/i.test(e.text)));
});

test("abort during streaming returns aborted_streaming without a canonical assistant message", async () => {
  const controller = new AbortController();
  const callModel: CallModel = async function* (request) {
    yield { type: "text_delta", text: "partial" };
    await new Promise<void>((resolve) => {
      if (request.signal.aborted) resolve();
      else request.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    throw new Error("aborted");
  };
  const { events, terminal } = await runQuery(
    baseParams({ callModel, signal: controller.signal }),
    (event) => {
      if (event.type === "text_delta") controller.abort("interrupt");
    },
  );
  assert.deepEqual(terminal, { reason: "aborted_streaming" });
  assert.equal(messageEvents(events).length, 0);
  assert.ok(events.some((e) => e.type === "text_delta" && e.text === "partial"));
});

test("abort during tool execution still yields one tool_result per tool_use", async () => {
  const controller = new AbortController();
  const aborter = testTool({
    name: "Aborter",
    readOnly: false,
    execute: async () => {
      controller.abort("interrupt");
      return { content: "stopped", isError: true };
    },
  });
  const echo = testTool({ name: "Echo", readOnly: false });
  const { callModel } = scriptedCallModel([
    {
      content: [
        toolUseBlock("a1", "Aborter", { text: "a" }),
        toolUseBlock("a2", "Echo", { text: "b" }),
        toolUseBlock("a3", "Echo", { text: "c" }),
      ],
    },
  ]);
  const { events, terminal } = await runQuery(
    baseParams({
      callModel,
      tools: [aborter, echo],
      signal: controller.signal,
    }),
  );
  assert.deepEqual(terminal, { reason: "aborted_tools" });
  const results = toolResults(events);
  assert.equal(results.length, 3);
  assert.deepEqual(results.map((r) => r.tool_use_id), ["a1", "a2", "a3"]);
  assert.equal(results[0]!.content, "stopped");
  assert.equal(results[1]!.is_error, true);
  assert.match(String(results[1]!.content), /Interrupted/);
  assert.equal(results[2]!.is_error, true);
});

test("max_tokens with a tool_use retries with a larger token limit and does not run truncated tools", async () => {
  const { dir, cleanup } = await makeTempDir();
  try {
    await writeFiles(dir, { "a.txt": "hello\n" });
    let ran = 0;
    const read = testTool({
      name: "Read",
      readOnly: true,
      execute: async () => {
        ran++;
        return { content: "read" };
      },
    });
    const truncatedContent = [
      { type: "text", text: "partial text" },
      toolUseBlock("t1", "Read", { file_path: "a.txt" }),
    ];
    const { callModel, requests } = scriptedCallModel([
      { text: "partial text", content: truncatedContent, stopReason: "max_tokens" },
      { text: "complete answer" },
    ]);
    const { events, terminal } = await runQuery(
      baseParams({ callModel, cwd: dir, tools: [read] }),
    );
    assert.deepEqual(terminal, { reason: "completed" });
    assert.equal(ran, 0, "truncated tool call must not execute");
    assert.equal(requests.length, 2);
    assert.equal(requests[0]!.maxTokens, 1000);
    assert.equal(requests[1]!.maxTokens, 2024);
    assert.equal(requests[1]!.messages.length, 1, "truncated assistant message was not appended");
    assert.ok(events.some((e) => e.type === "tombstone"));
    assert.ok(events.some((e) => e.type === "system" && /max_tokens/.test(e.text)));
    assert.deepEqual(toolResults(events), []);
    const assistantMessages = messageEvents(events).filter((m) => m.message.role === "assistant");
    assert.equal(assistantMessages.length, 1);
  } finally {
    await cleanup();
  }
});

test("overloaded model falls back once and tombstones partially streamed text", async () => {
  const { callModel, requests } = scriptedCallModel([
    {
      textBeforeError: "partial",
      error: apiError(529, "overloaded_error", "Overloaded"),
    },
    { text: "fallback answer" },
  ]);
  const { events, terminal } = await runQuery(
    baseParams({ callModel, fallbackModel: "fallback-model" }),
  );
  assert.deepEqual(terminal, { reason: "completed" });
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.model, "test-model");
  assert.equal(requests[1]!.model, "fallback-model");
  assert.ok(events.some((e) => e.type === "tombstone"));
  assert.ok(events.some((e) => e.type === "system" && /overloaded/i.test(e.text)));
  const last = messageEvents(events).filter((m) => m.message.role === "assistant").at(-1)!;
  assert.match(JSON.stringify(last.message.content), /fallback answer/);
});

test("non-overloaded API errors terminate with model_error", async () => {
  const { callModel } = scriptedCallModel([
    { error: apiError(400, "invalid_request_error", "bad request") },
  ]);
  const { events, terminal } = await runQuery(
    baseParams({ callModel, fallbackModel: "fallback-model" }),
  );
  assert.equal(terminal.reason, "model_error");
  assert.ok(events.some((e) => e.type === "system" && e.level === "error"));
});

test("prompt-too-long triggers reactive compaction and retries", async () => {
  const compacted = [{ role: "user" as const, content: "compacted history" }];
  const compactCalls: number[] = [];
  const compact: CompactFn = async (options) => {
    compactCalls.push(options.messages.length);
    return {
      messages: compacted,
      summary: "summary",
      preTokens: 900,
      postTokens: 50,
      usage: usageOf(40, 10),
      model: "test-model",
    };
  };
  const { callModel, requests } = scriptedCallModel([
    { error: badRequestError("prompt is too long: 999 tokens > 10 maximum") },
    { text: "after compact" },
  ]);
  const { events, terminal } = await runQuery(
    baseParams({
      callModel,
      compact,
      messages: [
        { role: "user", content: "old question" },
        { role: "assistant", content: "old answer" },
        { role: "user", content: "new question" },
      ],
      contextWindow: 100_000,
    }),
  );
  assert.deepEqual(terminal, { reason: "completed" });
  assert.deepEqual(compactCalls, [3]);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1]!.messages, compacted);
  const compactEvent = events.find((e) => e.type === "compact");
  assert.ok(compactEvent && compactEvent.type === "compact");
  assert.equal(compactEvent.trigger, "reactive");
  assert.ok(events.some((e) => e.type === "usage" && e.source === "compact"));
});

test("auto-compaction runs before the request and blocking limit stops oversized context", async () => {
  const bigText = "x".repeat(4000); // ~1000 tokens
  const compacted = [{ role: "user" as const, content: "short summary" }];
  const compact: CompactFn = async () => ({
    messages: compacted,
    summary: "short summary",
    preTokens: 1000,
    postTokens: 20,
    usage: usageOf(10, 5),
    model: "test-model",
  });
  const { callModel, requests } = scriptedCallModel([{ text: "ok" }]);
  const auto = await runQuery(
    baseParams({
      callModel,
      compact,
      messages: [
        { role: "user", content: bigText },
        { role: "assistant", content: "reply" },
        { role: "user", content: "next" },
      ],
      contextWindow: 1000, // 0.8 threshold = 800 tokens; 0.95 limit = 950
      autoCompact: true,
      tools: [],
    }),
  );
  assert.deepEqual(auto.terminal, { reason: "completed" });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]!.messages, compacted);
  assert.ok(auto.events.some((e) => e.type === "compact" && e.trigger === "auto"));

  const failing: CompactFn = async () => {
    throw new Error("summary unavailable");
  };
  const blocked = await runQuery(
    baseParams({
      callModel,
      compact: failing,
      messages: [
        { role: "user", content: bigText },
        { role: "assistant", content: "reply" },
        { role: "user", content: "next" },
      ],
      contextWindow: 1000,
      autoCompact: true,
      tools: [],
    }),
  );
  assert.deepEqual(blocked.terminal, { reason: "blocking_limit" });
  assert.ok(blocked.events.some((e) => e.type === "system" && /Auto-compaction failed/.test(e.text)));
});
