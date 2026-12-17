import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSummaryUserMessage,
  compactConversation,
  renderTranscript,
  selectRecentTail,
} from "../src/compact.ts";
import { stripThinkingBlocks } from "../src/messages.ts";
import { estimateTextTokens } from "../src/tokens.ts";
import type { MessageParam } from "../src/types.ts";
import { apiError, scriptedCallModel, usageOf } from "./helpers.ts";

const longUser: MessageParam = {
  role: "user",
  content: "Please inspect the codebase. " + "context ".repeat(500),
};
const assistant1: MessageParam = {
  role: "assistant",
  content: [
    { type: "text", text: "I will read the files." },
    { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "src/a.ts" } },
  ],
};
const toolResult: MessageParam = {
  role: "user",
  content: [
    { type: "tool_result", tool_use_id: "toolu_1", content: "1→const a = 1;" },
  ],
};
const recentUser: MessageParam = {
  role: "user",
  content: "Now rename a to b.",
};
const recentAssistant: MessageParam = {
  role: "assistant",
  content: [{ type: "text", text: "Done." }],
};

test("estimateTextTokens handles ASCII and non-ASCII text", () => {
  assert.equal(estimateTextTokens(""), 0);
  assert.equal(estimateTextTokens("abcd"), 1);
  assert.equal(estimateTextTokens("abcde"), 2);
  assert.equal(estimateTextTokens("你好"), 2);
});

test("renderTranscript includes tool calls/results but skips thinking", () => {
  const transcript = renderTranscript([
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "secret reasoning", signature: "sig" },
        { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "echo hi" } },
      ],
    } as unknown as MessageParam,
    toolResult,
  ]);
  assert.match(transcript, /\[tool_use id=toolu_1 name=Bash\]/);
  assert.match(transcript, /echo hi/);
  assert.match(transcript, /\[tool_result id=toolu_1\]/);
  assert.doesNotMatch(transcript, /secret reasoning/);
});

test("stripThinkingBlocks removes thinking only and drops empty assistant turns", () => {
  const messages = [
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "", signature: "sig" },
        { type: "redacted_thinking", data: "opaque" },
        { type: "text", text: "hello" },
      ],
    },
    {
      role: "assistant",
      content: [{ type: "thinking", thinking: "", signature: "sig2" }],
    },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "", signature: "sig3" },
        { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a" } },
      ],
    },
  ] as unknown as MessageParam[];
  const stripped = stripThinkingBlocks(messages);
  assert.equal(stripped.length, 3);
  assert.deepEqual(stripped[1], { role: "assistant", content: [{ type: "text", text: "hello" }] });
  assert.deepEqual(stripped[2], {
    role: "assistant",
    content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a" } }],
  });
  assert.equal(JSON.stringify(stripped).includes("thinking"), false);
});

test("selectRecentTail only cuts at a plain user message", () => {
  const messages = [longUser, assistant1, toolResult, recentUser, recentAssistant];
  const tail = selectRecentTail(messages, 30);
  assert.deepEqual(tail, [recentUser, recentAssistant]);

  // A budget that only fits the final tool_result + assistant turn cannot
  // cut in the middle of the tool pair, so no tail is kept.
  const noSafeCut = selectRecentTail(messages, 10);
  assert.deepEqual(noSafeCut, []);

  const all = selectRecentTail(messages, 1_000_000);
  assert.deepEqual(all, messages);
});

test("compactConversation summarizes earlier messages and keeps a valid recent tail", async () => {
  const messages = [longUser, assistant1, toolResult, recentUser, recentAssistant];
  const { callModel, requests } = scriptedCallModel([
    {
      text: "SUMMARY: user asked to inspect and rename code.",
      usage: { inputTokens: 300, outputTokens: 25 },
    },
  ]);
  const result = await compactConversation({
    messages,
    model: "claude-opus-5-5",
    maxTokens: 1000,
    signal: new AbortController().signal,
    contextWindow: 1000,
    callModel,
    instructions: "focus on renamed identifiers",
  });

  assert.equal(requests.length, 1);
  const request = requests[0]!;
  assert.equal(request.purpose, "compact");
  assert.deepEqual(request.tools, []);
  assert.match(request.system, /summarizing coding sessions/i);
  const prompt = String(request.messages[0]!.content);
  assert.match(prompt, /\[tool_use id=toolu_1 name=Read\]/);
  assert.match(prompt, /focus on renamed identifiers/);

  assert.equal(result.summary, "SUMMARY: user asked to inspect and rename code.");
  assert.deepEqual(result.usage, usageOf(300, 25));
  assert.equal(result.messages[0]!.role, "user");
  assert.equal(typeof result.messages[0]!.content, "string");
  assert.match(String(result.messages[0]!.content), /<context_compaction>/);
  assert.match(String(result.messages[0]!.content), /SUMMARY/);
  assert.deepEqual(result.messages.slice(1), selectRecentTail(messages, Math.floor(1000 * 0.15)));
  assert.ok(result.postTokens < result.preTokens);

  // Retained recent turns lose thinking blocks because compaction edits the prefix.
  const withThinking = [
    longUser,
    assistant1,
    toolResult,
    recentUser,
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "", signature: "sig" },
        { type: "text", text: "Done." },
      ],
    } as unknown as MessageParam,
  ];
  const { callModel: summaryModel } = scriptedCallModel([{ text: "SUMMARY" }]);
  const compactedWithThinking = await compactConversation({
    messages: withThinking,
    model: "m",
    maxTokens: 100,
    signal: new AbortController().signal,
    contextWindow: 1000,
    callModel: summaryModel,
  });
  assert.equal(JSON.stringify(compactedWithThinking.messages).includes("signature"), false);
  assert.match(JSON.stringify(compactedWithThinking.messages), /Done\./);

  // The summary message itself is a plain user message.
  const summaryMessage = buildSummaryUserMessage("abc");
  assert.equal(summaryMessage.role, "user");
});

test("compactConversation rejects empty summaries and propagates model errors", async () => {
  const messages = [longUser, assistant1, recentUser, recentAssistant];
  const empty = scriptedCallModel([{ text: "" }]);
  await assert.rejects(
    () =>
      compactConversation({
        messages,
        model: "m",
        maxTokens: 100,
        signal: new AbortController().signal,
        contextWindow: 1000,
        callModel: empty.callModel,
      }),
    /empty summary/,
  );

  const failing = scriptedCallModel([{ error: apiError(529, "overloaded_error") }]);
  await assert.rejects(
    () =>
      compactConversation({
        messages,
        model: "m",
        maxTokens: 100,
        signal: new AbortController().signal,
        contextWindow: 1000,
        callModel: failing.callModel,
      }),
    /overloaded/i,
  );
});
