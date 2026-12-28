/** #1571: only an affirmative completion reason yields a completed answer from the Anthropic, Bedrock and Gemini adapters. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { anthropicStreamParser, parseAnthropicResponse } from "../src/protocols/anthropic.js";
import { bedrockStreamParser, parseBedrockResponse } from "../src/protocols/bedrock_converse.js";
import { geminiStreamParser, parseGeminiResponse } from "../src/protocols/gemini.js";

const anthropic = (stop_reason?: string | null) => parseAnthropicResponse({ content: [{ type: "text", text: "x" }], stop_reason }, "o").finish;
const bedrock = (stopReason?: string) => parseBedrockResponse({ output: { message: { content: [{ text: "x" }] } }, stopReason }, "o").finish;
const gemini = (finishReason: string) => parseGeminiResponse({ candidates: [{ content: { parts: [{ text: "x" }] }, finishReason }] }, "o").finish;

test("anthropic and bedrock: a missing or unknown stop reason is not a completed answer", () => {
  for (const reason of [undefined, "pause_turn", "something_new"]) {
    assert.equal(anthropic(reason), "incomplete", `anthropic ${reason}`);
    assert.equal(bedrock(reason), "incomplete", `bedrock ${reason}`);
  }
  assert.equal(anthropic(null), "incomplete");
  assert.equal(bedrock("malformed_model_output"), "incomplete");
  assert.equal(bedrock("malformed_tool_use"), "incomplete");
});

test("gemini: only STOP completes", () => {
  for (const reason of ["OTHER", "UNEXPECTED_TOOL_CALL", "TOO_MANY_TOOL_CALLS", "SOMETHING_NEW"]) assert.equal(gemini(reason), "incomplete", reason);
  const p = geminiStreamParser("o");
  p.event(undefined, { candidates: [{ content: { parts: [{ functionCall: { name: "read_file", args: {} } }] }, finishReason: "UNEXPECTED_TOOL_CALL" }] });
  assert.equal(p.result().finish, "incomplete");
});

test("affirmative reasons still complete", () => {
  for (const reason of ["end_turn", "stop_sequence"]) {
    assert.equal(anthropic(reason), "stop");
    assert.equal(bedrock(reason), "stop");
  }
  assert.equal(anthropic("tool_use"), "tool_calls");
  assert.equal(bedrock("tool_use"), "tool_calls");
  assert.equal(gemini("STOP"), "stop");
});

test("anthropic stream: message_stop is completion evidence even from a server that omits stop_reason", () => {
  const p = anthropicStreamParser("o");
  p.event(undefined, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  p.event(undefined, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } });
  p.event(undefined, { type: "content_block_stop", index: 0 });
  assert.equal(p.result().finish, "incomplete", "no message_stop yet");
  p.event(undefined, { type: "message_stop" });
  assert.equal(p.result().finish, "stop");
});

test("bedrock stream: messageStop without a stop reason is not a completed answer", () => {
  const p = bedrockStreamParser("o");
  p.event("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "x" } });
  p.event("contentBlockStop", { contentBlockIndex: 0 });
  p.event("messageStop", {});
  assert.equal(p.result().finish, "incomplete");
});
