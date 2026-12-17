import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { makeTempDir, writeFiles } from "./helpers.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(TEST_DIR, "..", "src", "cli.ts");

type SseSpec = {
  text?: string;
  toolUses?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
  inputTokens?: number;
  outputTokens?: number;
  stopReason?: string;
};

type MockRequest = {
  url: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  body: {
    model: string;
    stream: boolean;
    messages: Array<{ role: string; content: unknown }>;
    tools?: Array<{ name: string }>;
    system?: unknown;
    max_tokens: number;
    cache_control?: { type: string };
  };
};

let messageCounter = 0;

function buildSseEvents(spec: SseSpec): Array<{ type: string } & Record<string, unknown>> {
  messageCounter++;
  const events: Array<{ type: string } & Record<string, unknown>> = [];
  events.push({
    type: "message_start",
    message: {
      id: `msg_mock_${messageCounter}`,
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: spec.inputTokens ?? 20,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  });
  let index = 0;
  if (spec.text !== undefined && spec.text !== "") {
    events.push({
      type: "content_block_start",
      index,
      content_block: { type: "text", text: "" },
    });
    const mid = Math.floor(spec.text.length / 2);
    const parts = mid > 0 ? [spec.text.slice(0, mid), spec.text.slice(mid)] : [spec.text];
    for (const part of parts) {
      events.push({
        type: "content_block_delta",
        index,
        delta: { type: "text_delta", text: part },
      });
    }
    events.push({ type: "content_block_stop", index });
    index++;
  }
  for (const toolUse of spec.toolUses ?? []) {
    events.push({
      type: "content_block_start",
      index,
      content_block: { type: "tool_use", id: toolUse.id, name: toolUse.name, input: {} },
    });
    events.push({
      type: "content_block_delta",
      index,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(toolUse.input) },
    });
    events.push({ type: "content_block_stop", index });
    index++;
  }
  events.push({
    type: "message_delta",
    delta: {
      stop_reason: spec.stopReason ?? (spec.toolUses && spec.toolUses.length > 0 ? "tool_use" : "end_turn"),
      stop_sequence: null,
    },
    usage: { output_tokens: spec.outputTokens ?? 7 },
  });
  events.push({ type: "message_stop" });
  return events;
}

function writeSse(res: ServerResponse, spec: SseSpec): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  for (const event of buildSseEvents(spec)) {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
}

async function startMockServer(
  handler: (body: MockRequest["body"], index: number) => SseSpec | Promise<SseSpec>,
): Promise<{
  url: string;
  requests: MockRequest[];
  close: () => Promise<void>;
}> {
  const requests: MockRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          requests.push({
            url: req.url,
            headers: req.headers,
            body,
          });
          const spec = await handler(body, requests.length - 1);
          writeSse(res, spec);
        } catch (error) {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end(String(error));
        }
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

async function runCliProcess(
  args: string[],
  options: { cwd: string; baseUrl?: string; configDir: string },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(CCPRI_|ANTHROPIC_|CLAUDE)/.test(key)) continue;
    env[key] = value;
  }
  env.NO_COLOR = "1";
  env.CCPRI_CONFIG_DIR = options.configDir;
  if (options.baseUrl) {
    env.ANTHROPIC_BASE_URL = options.baseUrl;
    env.ANTHROPIC_API_KEY = "sk-test-mock";
  }
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: options.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

test("CLI print mode streams via the Anthropic SDK and sends tools/system prompt", async () => {
  const { dir, cleanup } = await makeTempDir();
  const server = await startMockServer(() => ({
    text: "Hello from mock",
    inputTokens: 33,
    outputTokens: 4,
  }));
  try {
    const result = await runCliProcess(
      ["-p", "Say hi", "--model", "claude-opus-5-5", "--permission-mode", "bypassPermissions"],
      { cwd: dir, baseUrl: server.url, configDir: path.join(dir, "config") },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "Hello from mock\n");
    assert.equal(server.requests.length, 1);
    const request = server.requests[0]!;
    assert.match(request.url ?? "", /\/v1\/messages/);
    assert.equal(request.body.model, "claude-opus-5-5");
    assert.equal(request.body.stream, true);
    assert.equal(request.body.max_tokens, 64_000);
    assert.deepEqual(request.body.cache_control, { type: "ephemeral" });
    assert.deepEqual(
      request.body.tools?.map((tool) => tool.name),
      ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
    );
    assert.match(String(request.body.system), /ccpri/);
    assert.match(String(request.body.system), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(request.body.messages.length, 1);
    assert.deepEqual(request.body.messages[0], {
      role: "user",
      content: [{ type: "text", text: "Say hi" }],
    });
  } finally {
    await server.close();
    await cleanup();
  }
});

test("CLI runs a tool loop, reports JSON result, persists a session, and resumes it", async () => {
  const { dir: root, cleanup } = await makeTempDir();
  const workspace = path.join(root, "ws");
  const configDir = path.join(root, "config");
  await fs.mkdir(workspace);
  await writeFiles(workspace, { "hello.txt": "greetings\n" });

  const server = await startMockServer((body, index) => {
    if (index === 0) {
      return {
        toolUses: [{ id: "toolu_mock_1", name: "Read", input: { file_path: "hello.txt" } }],
        inputTokens: 25,
        outputTokens: 9,
      };
    }
    // If the latest message contains the tool result, answer about the file.
    const last = body.messages[body.messages.length - 1]!;
    if (last.role === "user" && JSON.stringify(last.content).includes("toolu_mock_1")) {
      return { text: "File says greetings.", inputTokens: 60, outputTokens: 6 };
    }
    return { text: "Resumed successfully.", inputTokens: 80, outputTokens: 5 };
  });

  try {
    const first = await runCliProcess(
      ["-p", "Read hello.txt", "--output-format", "json", "--permission-mode", "bypassPermissions"],
      { cwd: workspace, baseUrl: server.url, configDir },
    );
    assert.equal(first.code, 0, first.stderr);
    const payload = JSON.parse(first.stdout);
    assert.equal(payload.type, "result");
    assert.equal(payload.subtype, "success");
    assert.equal(payload.result, "File says greetings.");
    assert.equal(payload.num_turns, 2);
    assert.equal(payload.model, "claude-opus-5-5");
    assert.equal(payload.terminal.reason, "completed");
    assert.equal(payload.usage.input_tokens, 85);
    assert.equal(payload.usage.output_tokens, 15);
    assert.ok(payload.total_cost_usd > 0);

    assert.equal(server.requests.length, 2);
    const secondBody = server.requests[1]!.body;
    assert.equal(secondBody.messages.length, 3);
    assert.equal(secondBody.messages[1]!.role, "assistant");
    assert.equal(secondBody.messages[2]!.role, "user");
    assert.match(JSON.stringify(secondBody.messages[2]!.content), /toolu_mock_1/);
    assert.match(JSON.stringify(secondBody.messages[2]!.content), /greetings/);

    const sessionId: string = payload.session_id;
    const transcriptPath = path.join(
      configDir,
      "projects",
      // project directory slug ends with an 8-char hash; find the single session file
      ...(await fs.readdir(path.join(configDir, "projects"))).map((slug) =>
        path.join(slug, `${sessionId}.jsonl`),
      ),
    );
    const transcript = await fs.readFile(transcriptPath, "utf8");
    assert.match(transcript, /"type":"meta"/);
    assert.match(transcript, /Tool result|greetings/);

    // Resume the session by id and verify the model receives the prior history.
    const resumed = await runCliProcess(
      ["-p", "What did the file say?", "--resume", sessionId, "--output-format", "json"],
      { cwd: workspace, baseUrl: server.url, configDir },
    );
    assert.equal(resumed.code, 0, resumed.stderr);
    const resumedPayload = JSON.parse(resumed.stdout);
    assert.equal(resumedPayload.result, "Resumed successfully.");
    assert.equal(resumedPayload.session_id, sessionId);
    assert.equal(server.requests.length, 3);
    const resumedMessages = server.requests[2]!.body.messages;
    assert.equal(resumedMessages.length, 5);
    assert.equal(resumedMessages[0]!.role, "user");
    assert.equal(resumedMessages[4]!.role, "user");
    assert.deepEqual(resumedMessages[4]!.content, [
      { type: "text", text: "What did the file say?" },
    ]);

    // --continue picks the latest session for the workspace (same id here).
    const continued = await runCliProcess(
      ["-p", "One more question", "--continue", "--output-format", "json"],
      { cwd: workspace, baseUrl: server.url, configDir },
    );
    assert.equal(continued.code, 0, continued.stderr);
    assert.equal(JSON.parse(continued.stdout).session_id, sessionId);
  } finally {
    await server.close();
    await cleanup();
  }
});

test("CLI denies tools in default non-interactive mode unless an allow rule matches", async () => {
  const { dir, cleanup } = await makeTempDir();
  const server = await startMockServer((body, index) => {
    if (index === 0 || index === 2) {
      return {
        toolUses: [
          { id: `toolu_write_${index}`, name: "Write", input: { file_path: "created.txt", content: "hello" } },
        ],
      };
    }
    const last = body.messages[body.messages.length - 1]!;
    const denied = JSON.stringify(last.content).includes("is_error") || JSON.stringify(last.content).includes('"is_error":true');
    return { text: denied ? "Write was denied." : "Write succeeded." };
  });
  try {
    const deniedRun = await runCliProcess(
      ["-p", "create a file", "--output-format", "json"],
      { cwd: dir, baseUrl: server.url, configDir: path.join(dir, "cfg1") },
    );
    assert.equal(deniedRun.code, 0, deniedRun.stderr);
    const deniedPayload = JSON.parse(deniedRun.stdout);
    assert.equal(deniedPayload.result, "Write was denied.");
    await assert.rejects(() => fs.access(path.join(dir, "created.txt")));
    const deniedSecondCall = JSON.stringify(server.requests[1]!.body.messages[2]!.content);
    assert.match(deniedSecondCall, /is_error/);
    assert.match(deniedSecondCall, /non-interactively/);
    assert.match(deniedSecondCall, /--allowedTools/);

    // With an explicit allow rule, the same Write succeeds.
    const allowedRun = await runCliProcess(
      ["-p", "create a file", "--output-format", "json", "--allowedTools", "Write(created.txt)"],
      { cwd: dir, baseUrl: server.url, configDir: path.join(dir, "cfg2") },
    );
    assert.equal(allowedRun.code, 0, allowedRun.stderr);
    const allowedPayload = JSON.parse(allowedRun.stdout);
    assert.equal(allowedPayload.result, "Write succeeded.");
    assert.equal(await fs.readFile(path.join(dir, "created.txt"), "utf8"), "hello");
  } finally {
    await server.close();
    await cleanup();
  }
});

test("CLI rejects invalid options with exit code 2 and supports piped stdin context", async () => {
  const { dir, cleanup } = await makeTempDir();
  try {
    const bad = await runCliProcess(["--permission-mode", "nope", "-p", "hi"], {
      cwd: dir,
      configDir: path.join(dir, "cfg"),
    });
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /Invalid permission mode/);

    const unknown = await runCliProcess(["--not-a-flag"], {
      cwd: dir,
      configDir: path.join(dir, "cfg"),
    });
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /Unknown option/);

    // Piped stdin becomes context when no prompt is supplied.
    const server = await startMockServer(() => ({ text: "stdin handled" }));
    try {
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const env: NodeJS.ProcessEnv = {};
          for (const [key, value] of Object.entries(process.env)) {
            if (/^(CCPRI_|ANTHROPIC_|CLAUDE)/.test(key)) continue;
            env[key] = value;
          }
          env.NO_COLOR = "1";
          env.CCPRI_CONFIG_DIR = path.join(dir, "cfg-stdin");
          env.ANTHROPIC_BASE_URL = server.url;
          env.ANTHROPIC_API_KEY = "sk-test-mock";
          const child = spawn(process.execPath, [CLI_PATH], {
            cwd: dir,
            env,
            stdio: ["pipe", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
          child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
          child.stdin.end("Please summarize this input.");
        },
      );
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, "stdin handled\n");
      assert.equal(server.requests.length, 1);
      assert.deepEqual(server.requests[0]!.body.messages[0], {
        role: "user",
        content: [{ type: "text", text: "Please summarize this input." }],
      });
    } finally {
      await server.close();
    }
  } finally {
    await cleanup();
  }
});
