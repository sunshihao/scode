import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import test from "node:test";
import { SessionStore, projectDirForCwd } from "../src/session.ts";
import type { MessageParam } from "../src/types.ts";
import { makeTempDir, usageOf } from "./helpers.ts";

test("SessionStore persists messages, usage and compaction snapshots and replays them", async () => {
  const { dir: root, cleanup } = await makeTempDir();
  try {
    const workspace = `${root}/project`;
    const configDir = `${root}/config`;
    await fs.mkdir(workspace, { recursive: true });
    const session = await SessionStore.create({
      cwd: workspace,
      model: "claude-opus-5-5",
      configDir,
    });
    assert.equal(session.filePath.startsWith(projectDirForCwd(workspace, configDir)), true);
    assert.equal(session.history.length, 0);

    const user: MessageParam = { role: "user", content: [{ type: "text", text: "hi" }] };
    const assistant: MessageParam = {
      role: "assistant",
      content: [{ type: "text", text: "hello" }],
    };
    await session.appendMessage(user);
    await session.appendMessage(assistant);
    await session.appendUsage(usageOf(100, 20), "claude-opus-5-5");
    await session.appendUsage(usageOf(50, 10, 5, 15), "claude-opus-5-5");

    const summary: MessageParam = {
      role: "user",
      content: [{ type: "text", text: "<context_compaction>summary</context_compaction>" }],
    };
    const followUp: MessageParam = {
      role: "assistant",
      content: [{ type: "text", text: "continued" }],
    };
    await session.appendCompact([summary], {
      summary: "summary text",
      preTokens: 500,
      postTokens: 50,
    });
    assert.equal(session.history.length, 1);
    await session.appendMessage(followUp);

    const loaded = await SessionStore.load(workspace, session.id, { configDir });
    assert.deepEqual(loaded.history, [summary, followUp]);
    assert.equal(loaded.meta.model, "claude-opus-5-5");
    const total = loaded.totalUsage();
    assert.deepEqual(total, {
      inputTokens: 150,
      outputTokens: 30,
      cacheCreationInputTokens: 5,
      cacheReadInputTokens: 15,
    });
    const cost = loaded.totalCostUsd();
    assert.ok(cost !== null && cost > 0);
    assert.equal(loaded.warnings.length, 0);

    const byPath = await SessionStore.load(workspace, session.filePath, { configDir });
    assert.equal(byPath.id, session.id);
    assert.deepEqual(byPath.history, loaded.history);

    // Load by id without the project directory hint (searches all projects).
    const byId = await SessionStore.load(`${root}/elsewhere`, session.id, { configDir });
    assert.equal(byId.id, session.id);

    await assert.rejects(
      () => SessionStore.load(workspace, "does-not-exist", { configDir }),
      /Session not found/,
    );
  } finally {
    await cleanup();
  }
});

test("SessionStore.latest picks the most recently modified transcript and tolerates corrupt lines", async () => {
  const { dir: root, cleanup } = await makeTempDir();
  try {
    const workspace = `${root}/project`;
    const configDir = `${root}/config`;
    await fs.mkdir(workspace, { recursive: true });

    const first = await SessionStore.create({ cwd: workspace, model: "m", configDir });
    await first.appendMessage({ role: "user", content: "first" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await SessionStore.create({ cwd: workspace, model: "m", configDir });
    await second.appendMessage({ role: "user", content: "second" });
    await fs.appendFile(second.filePath, "{not valid json\n");

    const latest = await SessionStore.latest(workspace, { configDir });
    assert.equal(latest.id, second.id);
    assert.equal(latest.history.length, 1);
    assert.equal(latest.warnings.length, 1);

    const emptyWorkspace = `${root}/empty`;
    await fs.mkdir(emptyWorkspace, { recursive: true });
    await assert.rejects(
      () => SessionStore.latest(emptyWorkspace, { configDir }),
      /No previous sessions/,
    );
  } finally {
    await cleanup();
  }
});
