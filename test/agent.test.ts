import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import test from "node:test";
import { AgentSession } from "../src/agent.ts";
import { PermissionManager } from "../src/permissions.ts";
import { SessionStore } from "../src/session.ts";
import { ReadTool } from "../src/tools/read.ts";
import type { QueryEvent } from "../src/types.ts";
import {
  makeTempDir,
  scriptedCallModel,
  toolUseBlock,
  usageOf,
  writeFiles,
} from "./helpers.ts";

test("AgentSession runs a turn, persists history/usage, and resumes via SessionStore", async () => {
  const { dir: root, cleanup } = await makeTempDir();
  try {
    const workspace = path.join(root, "ws");
    const configDir = path.join(root, "cfg");
    await fs.mkdir(workspace);
    await writeFiles(workspace, { "hello.txt": "hi there\n" });

    const { callModel, requests } = scriptedCallModel([
      {
        content: [toolUseBlock("r1", "Read", { file_path: "hello.txt" })],
        usage: { inputTokens: 50, outputTokens: 10 },
      },
      {
        text: "I read the file.",
        usage: { inputTokens: 70, outputTokens: 12 },
      },
    ]);

    const agent = await AgentSession.create({
      cwd: workspace,
      model: "claude-opus-5-5",
      maxTokens: 2000,
      autoCompact: true,
      permissionManager: new PermissionManager({ mode: "bypassPermissions" }),
      configDir,
      callModel,
      projectInstructions: "",
    });

    const events: QueryEvent[] = [];
    const summary = await agent.send("read hello.txt", {
      signal: new AbortController().signal,
      canUseTool: async () => ({ behavior: "allow" }),
      onEvent: (event) => {
        events.push(event);
      },
    });

    assert.deepEqual(summary.terminal, { reason: "completed" });
    assert.equal(summary.finalText, "I read the file.");
    assert.equal(summary.turns, 2);
    assert.deepEqual(summary.usage, usageOf(120, 22));
    assert.ok(summary.costUsd !== null && summary.costUsd > 0);
    assert.equal(summary.sessionId, agent.session.id);
    assert.equal(agent.history.length, 4);
    assert.equal(agent.history[0]!.role, "user");
    assert.equal(agent.history[1]!.role, "assistant");
    assert.equal(agent.history[2]!.role, "user");
    assert.equal(agent.history[3]!.role, "assistant");
    assert.equal(agent.lastContextTokens, 70 + 12);
    assert.equal(requests[0]!.tools.length, 6);
    assert.ok(events.some((e) => e.type === "text_delta" && e.text === "I read the file."));

    // Reloading the persisted transcript reproduces the conversation.
    const loaded = await SessionStore.load(workspace, agent.session.id, { configDir });
    assert.deepEqual(loaded.history, agent.history);
    assert.deepEqual(loaded.totalUsage(), usageOf(120, 22));

    // Resuming a session restores history and keeps appending to the same file.
    const resumed = await AgentSession.create({
      cwd: workspace,
      model: "claude-opus-5-5",
      maxTokens: 2000,
      autoCompact: true,
      permissionManager: new PermissionManager({ mode: "bypassPermissions" }),
      configDir,
      callModel: scriptedCallModel([{ text: "second answer" }]).callModel,
      sessionStore: loaded,
      projectInstructions: "",
    });
    assert.equal(resumed.history.length, 4);
    const second = await resumed.send("second question", {
      signal: new AbortController().signal,
      canUseTool: async () => ({ behavior: "allow" }),
    });
    assert.deepEqual(second.terminal, { reason: "completed" });
    assert.equal(resumed.history.length, 6);
    assert.equal(resumed.session.filePath, agent.session.filePath);
  } finally {
    await cleanup();
  }
});

test("AgentSession manual compaction updates history, persists compact records and can clear", async () => {
  const { dir: root, cleanup } = await makeTempDir();
  try {
    const workspace = path.join(root, "ws");
    const configDir = path.join(root, "cfg");
    await fs.mkdir(workspace);

    const { callModel, requests } = scriptedCallModel([
      { text: "first reply" },
      { text: "This is the compacted summary." },
      { text: "new session reply" },
    ]);
    const agent = await AgentSession.create({
      cwd: workspace,
      model: "claude-opus-5-5",
      maxTokens: 2000,
      autoCompact: true,
      permissionManager: new PermissionManager({ mode: "bypassPermissions" }),
      configDir,
      callModel,
      projectInstructions: "",
    });
    await agent.send("first question", {
      signal: new AbortController().signal,
      canUseTool: async () => ({ behavior: "allow" }),
    });
    const beforeCompact = agent.history.length;
    assert.equal(beforeCompact, 2);

    const result = await agent.compactNow("focus on the question");
    assert.equal(requests[1]!.purpose, "compact");
    assert.equal(result.summary, "This is the compacted summary.");
    assert.equal(agent.lastContextTokens, null);
    const summaryMessage = agent.history[0]!;
    assert.match(JSON.stringify(summaryMessage), /compacted summary/);
    assert.ok(agent.history.length >= 1);

    const loaded = await SessionStore.load(workspace, agent.session.id, { configDir });
    assert.deepEqual(loaded.history, agent.history);

    const oldId = agent.session.id;
    await agent.clear();
    assert.notEqual(agent.session.id, oldId);
    assert.equal(agent.history.length, 0);
    const cleared = await SessionStore.load(workspace, oldId, { configDir });
    assert.equal(cleared.history.length >= 1, true, "old transcript is still readable");

    const reply = await agent.send("fresh start", {
      signal: new AbortController().signal,
      canUseTool: async () => ({ behavior: "allow" }),
    });
    assert.equal(reply.finalText, "new session reply");
    assert.equal(agent.history.length, 2);
  } finally {
    await cleanup();
  }
});

test("AgentSession in plan mode exposes only read-only tools to the model", async () => {
  const { dir: root, cleanup } = await makeTempDir();
  try {
    const workspace = path.join(root, "ws");
    const configDir = path.join(root, "cfg");
    await fs.mkdir(workspace);
    const { callModel, requests } = scriptedCallModel([{ text: "plan" }]);
    const agent = await AgentSession.create({
      cwd: workspace,
      model: "claude-opus-5-5",
      maxTokens: 1000,
      autoCompact: true,
      permissionManager: new PermissionManager({ mode: "plan" }),
      configDir,
      callModel,
      projectInstructions: "",
    });
    const summary = await agent.send("make a plan", {
      signal: new AbortController().signal,
      canUseTool: async () => ({ behavior: "allow" }),
    });
    assert.deepEqual(summary.terminal, { reason: "completed" });
    assert.deepEqual(
      requests[0]!.tools.map((tool) => tool.name),
      ["Read", "Glob", "Grep"],
    );
    const prompt = requests[0]!.system;
    assert.match(prompt, /Plan mode/);
    // Private tool list remains unchanged.
    assert.equal(ReadTool.readOnly, true);
  } finally {
    await cleanup();
  }
});
