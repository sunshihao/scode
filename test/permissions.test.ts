import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import test from "node:test";
import {
  PermissionManager,
  matchRuleSubject,
  parseRule,
  parseRuleList,
} from "../src/permissions.ts";
import { ReadTool } from "../src/tools/read.ts";
import { WriteTool } from "../src/tools/write.ts";
import { EditTool } from "../src/tools/edit.ts";
import { BashTool } from "../src/tools/bash.ts";
import { GrepTool } from "../src/tools/grep.ts";
import type { Tool } from "../src/tools/types.ts";
import { makeTempDir } from "./helpers.ts";

function baseCtx(cwd: string) {
  return { cwd, signal: new AbortController().signal, fileState: new Map() };
}

function asTool<I extends object>(tool: Tool<I>): Tool<Record<string, unknown>> {
  return tool as unknown as Tool<Record<string, unknown>>;
}

test("parseRuleList splits outside parentheses and keeps command subjects intact", () => {
  assert.deepEqual(
    parseRuleList('Read, Glob, Bash(git status:*), Edit(src/**) Bash(echo $(date))'),
    ["Read", "Glob", "Bash(git status:*)", "Edit(src/**)", "Bash(echo $(date))"],
  );
  assert.deepEqual(parseRuleList("  "), []);
  assert.equal(parseRule("Read")?.tool, "Read");
  assert.equal(parseRule("Bash(git status)")?.subject, "git status");
  assert.equal(parseRule("Bash("), null);
  assert.equal(parseRule("1bad"), null);
});

test("rule subjects match Bash prefixes, exact commands, wildcards and file globs", () => {
  const prefix = parseRule("Bash(git status:*)")!;
  assert.equal(matchRuleSubject(prefix, "Bash", "git status"), true);
  assert.equal(matchRuleSubject(prefix, "Bash", "git status --short"), true);
  assert.equal(matchRuleSubject(prefix, "Bash", "git statusx"), false);
  assert.equal(matchRuleSubject(prefix, "Bash", "git push"), false);

  const exact = parseRule("Bash(npm test)")!;
  assert.equal(matchRuleSubject(exact, "Bash", "npm test"), true);
  assert.equal(matchRuleSubject(exact, "Bash", "npm test --watch"), false);

  const wildcard = parseRule("Bash(git *)")!;
  assert.equal(matchRuleSubject(wildcard, "Bash", "git log --oneline"), true);
  assert.equal(matchRuleSubject(wildcard, "Bash", "ls"), false);

  const editGlob = parseRule("Edit(src/**)")!;
  assert.equal(matchRuleSubject(editGlob, "Edit", "src/a.ts"), true);
  assert.equal(matchRuleSubject(editGlob, "Edit", "src/deep/b.ts"), true);
  assert.equal(matchRuleSubject(editGlob, "Edit", "other/src/a.ts"), false);
  assert.equal(matchRuleSubject(editGlob, "Read", "src/a.ts"), false);

  assert.equal(matchRuleSubject(parseRule("Read")!, "Read", "anything"), true);
  assert.equal(matchRuleSubject(parseRule("Write(*)")!, "Write", "x.txt"), true);
});

test("default mode allows in-cwd reads, asks for writes and outside reads", async () => {
  const { dir, cleanup } = await makeTempDir();
  const outside = await makeTempDir();
  try {
    await fs.writeFile(path.join(dir, "a.txt"), "hello");
    const manager = new PermissionManager({ mode: "default" });
    const ctx = baseCtx(dir);

    const read = await manager.evaluate(asTool(ReadTool), { file_path: "a.txt" }, ctx);
    assert.equal(read.decision, "allow");

    const outsideRead = await manager.evaluate(
      asTool(ReadTool),
      { file_path: path.join(outside.dir, "x.txt") },
      ctx,
    );
    assert.equal(outsideRead.decision, "ask");
    assert.match(outsideRead.message, /outside the working directory/);

    const write = await manager.evaluate(
      asTool(WriteTool),
      { file_path: "new.txt", content: "x" },
      ctx,
    );
    assert.equal(write.decision, "ask");
    assert.equal(write.rule, "Write(new.txt)");
    assert.ok(write.request);

    const bash = await manager.evaluate(asTool(BashTool), { command: "echo hi" }, ctx);
    assert.equal(bash.decision, "ask");
    assert.equal(bash.rule, "Bash(echo hi)");
  } finally {
    await cleanup();
    await outside.cleanup();
  }
});

test("acceptEdits allows in-cwd edits, but outside paths and symlink escapes still ask", async () => {
  const { dir, cleanup } = await makeTempDir();
  const outside = await makeTempDir();
  try {
    await fs.writeFile(path.join(dir, "a.txt"), "hello");
    await fs.symlink(outside.dir, path.join(dir, "escape"));
    const manager = new PermissionManager({ mode: "acceptEdits" });
    const ctx = baseCtx(dir);

    const inside = await manager.evaluate(
      asTool(EditTool),
      { file_path: "a.txt", old_string: "hello", new_string: "hi" },
      ctx,
    );
    assert.equal(inside.decision, "allow");

    const outsideEdit = await manager.evaluate(
      asTool(WriteTool),
      { file_path: path.join(outside.dir, "x.txt"), content: "x" },
      ctx,
    );
    assert.equal(outsideEdit.decision, "ask");
    assert.match(outsideEdit.message, /outside the working directory/);

    const symlinkWrite = await manager.evaluate(
      asTool(WriteTool),
      { file_path: "escape/pwn.txt", content: "x" },
      ctx,
    );
    assert.equal(symlinkWrite.decision, "ask", "symlink pointing outside cwd must not auto-approve");

    const bash = await manager.evaluate(asTool(BashTool), { command: "echo hi" }, ctx);
    assert.equal(bash.decision, "ask");
  } finally {
    await cleanup();
    await outside.cleanup();
  }
});

test("plan mode denies non-read-only tools and bypass allows them unless denied by rule", async () => {
  const { dir, cleanup } = await makeTempDir();
  try {
    await fs.writeFile(path.join(dir, "a.txt"), "hello");
    const ctx = baseCtx(dir);

    const plan = new PermissionManager({ mode: "plan" });
    const planWrite = await plan.evaluate(
      asTool(WriteTool),
      { file_path: "a.txt", content: "x" },
      ctx,
    );
    assert.equal(planWrite.decision, "deny");
    assert.match(planWrite.message, /Plan mode/);
    const planRead = await plan.evaluate(asTool(ReadTool), { file_path: "a.txt" }, ctx);
    assert.equal(planRead.decision, "allow");
    const planBash = await plan.evaluate(asTool(BashTool), { command: "ls" }, ctx);
    assert.equal(planBash.decision, "deny");

    const bypass = new PermissionManager({ mode: "bypassPermissions" });
    const bypassWrite = await bypass.evaluate(
      asTool(WriteTool),
      { file_path: path.join(dir, "a.txt"), content: "x" },
      ctx,
    );
    assert.equal(bypassWrite.decision, "allow");

    const denied = new PermissionManager({
      mode: "bypassPermissions",
      denyRules: ["Bash(rm:*)"],
    });
    const rm = await denied.evaluate(asTool(BashTool), { command: "rm -rf build" }, ctx);
    assert.equal(rm.decision, "deny");
    assert.match(rm.message, /denied by rule/i);
  } finally {
    await cleanup();
  }
});

test("allow rules override asks; session rules can be added and deny rules win", async () => {
  const { dir, cleanup } = await makeTempDir();
  try {
    await fs.writeFile(path.join(dir, "a.txt"), "hello");
    const manager = new PermissionManager({
      mode: "default",
      allowRules: ["Bash(git status:*)", "Read(src/**)"],
      denyRules: ["Bash(git push:*)"],
    });
    const ctx = baseCtx(dir);
    await fs.mkdir(path.join(dir, "src"));
    await fs.writeFile(path.join(dir, "src", "a.txt"), "x");

    assert.equal(
      (await manager.evaluate(asTool(BashTool), { command: "git status -s" }, ctx)).decision,
      "allow",
    );
    assert.equal(
      (await manager.evaluate(asTool(BashTool), { command: "git push origin main" }, ctx)).decision,
      "deny",
    );
    assert.equal(
      (await manager.evaluate(asTool(ReadTool), { file_path: "src/a.txt" }, ctx)).decision,
      "allow",
    );
    assert.equal(
      (await manager.evaluate(asTool(GrepTool), { pattern: "x", path: "src" }, ctx)).decision,
      "allow",
    );
    const writeBefore = await manager.evaluate(
      asTool(WriteTool),
      { file_path: "src/new.txt", content: "x" },
      ctx,
    );
    assert.equal(writeBefore.decision, "ask");

    manager.addAllowRule("Write(src/new.txt)");
    const writeAfter = await manager.evaluate(
      asTool(WriteTool),
      { file_path: "src/new.txt", content: "x" },
      ctx,
    );
    assert.equal(writeAfter.decision, "allow");
    assert.ok(manager.listAllowRules().includes("Write(src/new.txt)"));
    assert.deepEqual(manager.listDenyRules(), ["Bash(git push:*)"]);
  } finally {
    await cleanup();
  }
});
