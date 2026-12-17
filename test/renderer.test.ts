import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";
import { PrintRenderer, TerminalRenderer } from "../src/ui/renderer.ts";

function collector(): { stream: Writable; text: () => string } {
  let data = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      data += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => data };
}

test("TerminalRenderer prints streamed text, tool calls, results and system notes", () => {
  const out = collector();
  const renderer = new TerminalRenderer(out.stream);
  renderer.handleEvent({ type: "stream_request_start" });
  renderer.handleEvent({ type: "text_delta", text: "Checking " });
  renderer.handleEvent({ type: "text_delta", text: "the file." });
  renderer.handleEvent({
    type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Checking the file." },
        { type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/a.ts" } },
      ],
    },
  });
  renderer.handleEvent({
    type: "message",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "t1",
          content: "     1→const a = 1;\n     2→const b = 2;\n     3→const c = 3;",
        },
      ],
    },
  });
  renderer.handleEvent({ type: "compact", messages: [], summary: "s", preTokens: 1000, postTokens: 100, trigger: "auto" });
  renderer.handleEvent({ type: "system", level: "warning", text: "watch out" });
  renderer.endTurn();
  const text = out.text();
  assert.match(text, /● Checking the file\./);
  assert.match(text, /● Read\(src\/a\.ts\)/);
  assert.match(text, /⎿\s+1→const a = 1;/);
  assert.match(text, /3→const c = 3;/);
  assert.match(text, /Context compacted \(auto\)/);
  assert.match(text, /watch out/);
});

test("TerminalRenderer prints assistant text when no deltas were streamed and handles tombstones", () => {
  const out = collector();
  const renderer = new TerminalRenderer(out.stream);
  renderer.handleEvent({ type: "stream_request_start" });
  renderer.handleEvent({ type: "text_delta", text: "partial" });
  renderer.handleEvent({ type: "tombstone" });
  renderer.handleEvent({ type: "stream_request_start" });
  renderer.handleEvent({
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: "final answer" }] },
  });
  renderer.endTurn();
  const text = out.text();
  assert.match(text, /partial response discarded/);
  assert.match(text, /● final answer/);
  assert.match(text, /● partial/);
});

test("PrintRenderer writes only assistant text to stdout and tool activity to stderr when verbose", () => {
  const stdout = collector();
  const stderr = collector();
  const renderer = new PrintRenderer({
    verbose: true,
    stdout: stdout.stream,
    stderr: stderr.stream,
  });
  renderer.handleEvent({ type: "stream_request_start" });
  renderer.handleEvent({ type: "text_delta", text: "Hello " });
  renderer.handleEvent({ type: "text_delta", text: "world" });
  renderer.handleEvent({
    type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Hello world" },
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "echo hi" } },
      ],
    },
  });
  renderer.handleEvent({
    type: "message",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "hi" }],
    },
  });
  renderer.handleEvent({ type: "system", level: "warning", text: "heads up" });
  renderer.finish();
  assert.equal(stdout.text(), "Hello world\n");
  assert.match(stderr.text(), /\[tool\] Bash\(echo hi\)/);
  assert.match(stderr.text(), /\[result\] hi/);
  assert.match(stderr.text(), /warning: heads up/);

  const quietOut = collector();
  const quietErr = collector();
  const quiet = new PrintRenderer({ verbose: false, stdout: quietOut.stream, stderr: quietErr.stream });
  quiet.handleEvent({ type: "stream_request_start" });
  quiet.handleEvent({
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: "no deltas" }] },
  });
  quiet.handleEvent({
    type: "message",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "quiet" }] },
  });
  quiet.finish();
  assert.equal(quietOut.text(), "no deltas\n");
  assert.equal(quietErr.text(), "");
});
