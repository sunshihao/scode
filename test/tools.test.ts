import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import test from "node:test";
import { ReadTool } from "../src/tools/read.ts";
import { WriteTool } from "../src/tools/write.ts";
import { EditTool } from "../src/tools/edit.ts";
import { GlobTool } from "../src/tools/glob.ts";
import { GrepTool } from "../src/tools/grep.ts";
import { BashTool } from "../src/tools/bash.ts";
import { globToRegExp } from "../src/tools/globMatch.ts";
import { validateInput } from "../src/tools/schema.ts";
import type { ToolContext } from "../src/tools/types.ts";
import type { PermissionMode } from "../src/types.ts";
import { makeTempDir, writeFiles } from "./helpers.ts";

function makeCtx(cwd: string, mode: PermissionMode = "bypassPermissions"): ToolContext {
  return {
    cwd,
    signal: new AbortController().signal,
    fileState: new Map(),
    permissionMode: mode,
  };
}

test("globToRegExp supports **, *, ?, braces and classes", () => {
  assert.equal(globToRegExp("**/*.ts").test("a.ts"), true);
  assert.equal(globToRegExp("**/*.ts").test("src/deep/a.ts"), true);
  assert.equal(globToRegExp("**/*.ts").test("src/deep/a.js"), false);
  assert.equal(globToRegExp("src/**/*.{ts,tsx}").test("src/a.tsx"), true);
  assert.equal(globToRegExp("src/**/*.{ts,tsx}").test("src/x/y/a.ts"), true);
  assert.equal(globToRegExp("src/*.ts").test("src/x/a.ts"), false);
  assert.equal(globToRegExp("file?.txt").test("file1.txt"), true);
  assert.equal(globToRegExp("file?.txt").test("file10.txt"), false);
  assert.equal(globToRegExp("[ab].md").test("a.md"), true);
  assert.equal(globToRegExp("[!ab].md").test("c.md"), true);
});

test("validateInput checks required, types, enum and unknown properties", () => {
  const schema = {
    type: "object" as const,
    properties: {
      name: { type: "string" as const, minLength: 1 },
      count: { type: "integer" as const, minimum: 1 },
      mode: { type: "string" as const, enum: ["a", "b"] },
    },
    required: ["name"],
    additionalProperties: false,
  };
  assert.equal(validateInput(schema, { name: "x" }).ok, true);
  const missing = validateInput(schema, {});
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? "" : missing.error, /name.*required/);
  const wrongType = validateInput(schema, { name: "x", count: 1.5 });
  assert.equal(wrongType.ok, false);
  const unknown = validateInput(schema, { name: "x", extra: true });
  assert.equal(unknown.ok, false);
  assert.match(unknown.ok ? "" : unknown.error, /unknown property/);
  const badEnum = validateInput(schema, { name: "x", mode: "c" });
  assert.equal(badEnum.ok, false);
});

test("Read returns numbered lines with offset/limit and detects binary files", async () => {
  const { dir, cleanup } = await makeTempDir();
  try {
    await writeFiles(dir, { "a.txt": "one\ntwo\nthree\nfour\n" });
    const ctx = makeCtx(dir);
    const result = await ReadTool.call({ file_path: "a.txt", offset: 2, limit: 2 }, ctx);
    assert.equal(result.isError, undefined);
    assert.equal(result.content, "     2→two\n     3→three\n\n... [1 more line(s); continue with offset=4]");
    assert.match(result.display ?? "", /lines 2-3 of 4/);
    assert.ok(ctx.fileState.has(path.join(dir, "a.txt")));

    const missing = await ReadTool.call({ file_path: "nope.txt" }, ctx);
    assert.equal(missing.isError, true);
    assert.match(missing.content, /does not exist/);

    await fs.writeFile(path.join(dir, "bin.dat"), Buffer.from([1, 0, 2, 3]));
    const binary = await ReadTool.call({ file_path: "bin.dat" }, ctx);
    assert.equal(binary.isError, true);
    assert.match(binary.content, /binary file/);

    await fs.writeFile(path.join(dir, "empty.txt"), "");
    const empty = await ReadTool.call({ file_path: "empty.txt" }, ctx);
    assert.equal(empty.content, "(empty file)");
  } finally {
    await cleanup();
  }
});

test("Write creates parents and requires Read before overwriting an existing file", async () => {
  const { dir, cleanup } = await makeTempDir();
  try {
    const ctx = makeCtx(dir);
    const created = await WriteTool.call(
      { file_path: "nested/dir/new.txt", content: "hello\nworld\n" },
      ctx,
    );
    assert.equal(created.isError, undefined);
    assert.equal(await fs.readFile(path.join(dir, "nested/dir/new.txt"), "utf8"), "hello\nworld\n");

    const overwrite = await WriteTool.call({ file_path: "nested/dir/new.txt", content: "x" }, ctx);
    assert.equal(overwrite.isError, undefined, "file written earlier counts as known");

    const secondCtx = makeCtx(dir);
    const blocked = await WriteTool.call(
      { file_path: "nested/dir/new.txt", content: "without read" },
      secondCtx,
    );
    assert.equal(blocked.isError, true);
    assert.match(blocked.content, /has not been read/);

    const read = await ReadTool.call({ file_path: "nested/dir/new.txt" }, secondCtx);
    assert.equal(read.isError, undefined);
    const allowed = await WriteTool.call(
      { file_path: "nested/dir/new.txt", content: "overwritten" },
      secondCtx,
    );
    assert.equal(allowed.isError, undefined);
    assert.equal(await fs.readFile(path.join(dir, "nested/dir/new.txt"), "utf8"), "overwritten");
  } finally {
    await cleanup();
  }
});

test("Edit requires a fresh Read, handles uniqueness, replace_all and mtime changes", async () => {
  const { dir, cleanup } = await makeTempDir();
  try {
    await writeFiles(dir, { "code.ts": "const a = 1;\nconst b = a + a;\n" });
    const ctx = makeCtx(dir);

    const beforeRead = await EditTool.call(
      { file_path: "code.ts", old_string: "const a = 1;", new_string: "const a = 2;" },
      ctx,
    );
    assert.equal(beforeRead.isError, true);

    await ReadTool.call({ file_path: "code.ts" }, ctx);
    const nonUnique = await EditTool.call(
      { file_path: "code.ts", old_string: "a", new_string: "z" },
      ctx,
    );
    assert.equal(nonUnique.isError, true);
    assert.match(nonUnique.content, /appears 3 times/);

    const replaced = await EditTool.call(
      { file_path: "code.ts", old_string: "a", new_string: "z", replace_all: true },
      ctx,
    );
    assert.equal(replaced.isError, undefined);
    assert.equal(await fs.readFile(path.join(dir, "code.ts"), "utf8"), "const z = 1;\nconst b = z + z;\n");

    const notFound = await EditTool.call(
      { file_path: "code.ts", old_string: "missing", new_string: "x" },
      ctx,
    );
    assert.equal(notFound.isError, true);
    assert.match(notFound.content, /was not found/);

    // External modification after the last read/edit must be detected.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await fs.appendFile(path.join(dir, "code.ts"), "// changed externally\n");
    const stale = await EditTool.call(
      { file_path: "code.ts", old_string: "const z = 1;", new_string: "const z = 2;" },
      ctx,
    );
    assert.equal(stale.isError, true);
    assert.match(stale.content, /modified since it was last read/);
  } finally {
    await cleanup();
  }
});

test("Glob finds files, ignores node_modules/.git, and honors patterns", async () => {
  const { dir, cleanup } = await makeTempDir();
  try {
    await writeFiles(dir, {
      "src/a.ts": "",
      "src/deep/b.ts": "",
      "src/view.tsx": "",
      "README.md": "",
      "node_modules/pkg/index.ts": "",
      ".git/hooks/pre-commit.ts": "",
      ".github/workflow.yml": "",
    });
    const ctx = makeCtx(dir);
    const tsFiles = await GlobTool.call({ pattern: "**/*.ts" }, ctx);
    assert.equal(tsFiles.isError, undefined);
    assert.deepEqual(tsFiles.content.split("\n"), ["src/a.ts", "src/deep/b.ts"]);

    const tsx = await GlobTool.call({ pattern: "**/*.{ts,tsx}", path: "src" }, ctx);
    // Output paths are cwd-relative even when searching a subdirectory.
    assert.deepEqual(tsx.content.split("\n"), ["src/a.ts", "src/deep/b.ts", "src/view.tsx"]);

    const hidden = await GlobTool.call({ pattern: ".github/*.yml" }, ctx);
    assert.equal(hidden.content, ".github/workflow.yml");

    const none = await GlobTool.call({ pattern: "**/*.rs" }, ctx);
    assert.equal(none.content, "No files found.");
  } finally {
    await cleanup();
  }
});

test("Grep supports output modes, flags, context, glob and multiline", async () => {
  const { dir, cleanup } = await makeTempDir();
  try {
    await writeFiles(dir, {
      "a.ts": "const apple = 1;\nconst banana = 2;\nconst APPLE = apple;\n",
      "b.md": "apple pie\n",
      "c.ts": "let x = 1;\nlet y = 2;\n",
    });
    const ctx = makeCtx(dir);

    const files = await GrepTool.call({ pattern: "apple" }, ctx);
    assert.equal(files.isError, undefined);
    assert.deepEqual(files.content.split("\n").sort(), ["a.ts", "b.md"]);

    const content = await GrepTool.call(
      { pattern: "apple", path: "a.ts", output_mode: "content" },
      ctx,
    );
    assert.equal(
      content.content,
      "a.ts:1:const apple = 1;\n--\na.ts:3:const APPLE = apple;",
    );

    const insensitive = await GrepTool.call(
      { pattern: "apple", path: "a.ts", output_mode: "content", "-i": true },
      ctx,
    );
    assert.equal(
      insensitive.content,
      "a.ts:1:const apple = 1;\n--\na.ts:3:const APPLE = apple;",
    );

    const context = await GrepTool.call(
      { pattern: "banana", path: "a.ts", output_mode: "content", "-C": 1 },
      ctx,
    );
    assert.equal(
      context.content,
      "a.ts-1-const apple = 1;\na.ts:2:const banana = 2;\na.ts-3-const APPLE = apple;",
    );

    const globFiltered = await GrepTool.call(
      { pattern: "apple", glob: "*.ts" },
      ctx,
    );
    assert.equal(globFiltered.content, "a.ts");

    const counts = await GrepTool.call(
      { pattern: "apple", output_mode: "count", "-i": true },
      ctx,
    );
    assert.deepEqual(counts.content.split("\n").sort(), ["a.ts:2", "b.md:1"]);

    const multiline = await GrepTool.call(
      { pattern: "x = 1;\\nlet y", path: "c.ts", output_mode: "content", multiline: true },
      ctx,
    );
    assert.equal(multiline.content, "c.ts:1:x = 1;\nlet y");

    const invalid = await GrepTool.call({ pattern: "(" }, ctx);
    assert.equal(invalid.isError, true);
    assert.match(invalid.content, /Invalid regular expression/);

    const noMatch = await GrepTool.call({ pattern: "zzz" }, ctx);
    assert.equal(noMatch.content, "No matches found.");
  } finally {
    await cleanup();
  }
});

test("Bash runs commands, reports exit codes and enforces timeouts", async () => {
  const { dir, cleanup } = await makeTempDir();
  try {
    const ctx = makeCtx(dir);
    const ok = await BashTool.call({ command: "echo hello && echo err >&2" }, ctx);
    assert.equal(ok.isError, false);
    assert.match(ok.content, /hello/);
    assert.match(ok.content, /err/);

    const fail = await BashTool.call({ command: "echo bad; exit 3" }, ctx);
    assert.equal(fail.isError, true);
    assert.match(fail.content, /bad/);
    assert.match(fail.content, /Exit code 3/);

    const started = Date.now();
    const timedOut = await BashTool.call({ command: "sleep 5", timeout: 150 }, ctx);
    assert.equal(timedOut.isError, true);
    assert.match(timedOut.content, /timed out/);
    assert.ok(Date.now() - started < 3000, "timeout should stop the command quickly");

    const aborted = new AbortController();
    aborted.abort();
    const abortedCtx = { ...ctx, signal: aborted.signal };
    const interrupted = await BashTool.call({ command: "echo nope" }, abortedCtx);
    assert.equal(interrupted.isError, true);
    assert.match(interrupted.content, /interrupted/);
  } finally {
    await cleanup();
  }
});
