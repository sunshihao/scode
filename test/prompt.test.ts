import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import test from "node:test";
import { buildSystemPrompt, loadProjectInstructions } from "../src/prompt.ts";
import { makeTempDir, writeFiles } from "./helpers.ts";

test("loadProjectInstructions reads CLAUDE.md from root to cwd and .ccpri/CLAUDE.md", async () => {
  const { dir, cleanup } = await makeTempDir();
  try {
    const nested = path.join(dir, "project", "sub");
    await fs.mkdir(nested, { recursive: true });
    await writeFiles(dir, {
      "project/CLAUDE.md": "PARENT RULES",
      "project/sub/CLAUDE.md": "CWD RULES",
      "project/sub/.ccpri/CLAUDE.md": "LOCAL RULES",
    });
    const instructions = await loadProjectInstructions(nested);
    assert.match(instructions, /PARENT RULES/);
    assert.match(instructions, /CWD RULES/);
    assert.match(instructions, /LOCAL RULES/);
    assert.ok(instructions.indexOf("PARENT RULES") < instructions.indexOf("CWD RULES"));
    assert.ok(instructions.indexOf("CWD RULES") < instructions.indexOf("LOCAL RULES"));
    assert.match(instructions, /Project instructions/);

    const empty = await makeTempDir();
    try {
      const none = await loadProjectInstructions(empty.dir);
      // Ancestors above a temp directory normally have no CLAUDE.md, but do
      // not fail if the environment happens to provide one.
      assert.equal(typeof none, "string");
    } finally {
      await empty.cleanup();
    }
  } finally {
    await cleanup();
  }
});

test("buildSystemPrompt includes environment, plan mode, project and appended instructions", () => {
  const base = buildSystemPrompt({
    cwd: "/work/repo",
    model: "claude-opus-5-5",
    permissionMode: "default",
    projectInstructions: "PROJECT DOCS",
    appendSystemPrompt: "APPENDED",
    date: "2026-01-02",
    homeDir: "/home/tester",
  });
  assert.match(base, /You are ccpri/);
  assert.match(base, /Working directory: \/work\/repo/);
  assert.match(base, /Home directory: \/home\/tester/);
  assert.match(base, /Date: 2026-01-02/);
  assert.match(base, /Model: claude-opus-5-5/);
  assert.match(base, /Permission mode: default/);
  assert.match(base, /PROJECT DOCS/);
  assert.match(base, /APPENDED/);
  assert.doesNotMatch(base, /Plan mode/);

  const plan = buildSystemPrompt({
    cwd: "/work/repo",
    model: "m",
    permissionMode: "plan",
    date: "2026-01-02",
  });
  assert.match(plan, /# Plan mode/);
  assert.match(plan, /read-only plan mode/);

  const custom = buildSystemPrompt({
    cwd: "/work/repo",
    model: "m",
    permissionMode: "default",
    customSystemPrompt: "CUSTOM CORE ONLY",
    appendSystemPrompt: "TAIL",
    date: "2026-01-02",
  });
  assert.match(custom, /^CUSTOM CORE ONLY/);
  assert.doesNotMatch(custom, /You are ccpri/);
  assert.match(custom, /TAIL/);
});
