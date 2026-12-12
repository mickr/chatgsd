import { expect, it, vi } from "vitest";
import { investigationEvents } from "./investigation";

it("keeps a ranged note read attached to its original lines and discards pre-tool narration", () => {
  const resolve = vi.fn();
  const { receive } = investigationEvents(new AbortController().signal, resolve, vi.fn());
  receive({ type: "text_delta", text: "I'll check the sample size." });
  receive({ type: "tool_call", callId: "read", name: "read_notes", input: { ids: ["Pilot.md"] } });
  receive({ type: "tool_result", callId: "read", ok: true,
    output: "## Pilot\nID: Pilot.md\nModified: yesterday\nLines 7-8 of 15. Continue from line 9.\n\nTwenty samples.\nNo baseline." });
  receive({ type: "text_delta", text: "{}" });
  receive({ type: "done", stopReason: "completed" });
  expect(resolve.mock.calls[0][0]).toMatchObject({
    text: "{}", sources: [{ origin: "Pilot.md", text: "Twenty samples.\nNo baseline.", startLine: 7, endLine: 8, truncated: true }],
  });
});

it("keeps the end of a complete tool read and excludes truncation notices from evidence", () => {
  const result = vi.fn();
  const { receive } = investigationEvents(new AbortController().signal, result, vi.fn());
  const long = "a".repeat(33000) + " An exception applies.";
  const page = "URL: https://example.org/\n---\nLines 1-1 of 1 (the whole page)\n\n";
  for (const [callId, name, output] of [
    ["full", "web_fetch", page + long],
    ["part", "web_fetch", page + "Beginning\n\n[The page was longer than ChatGSD reads; the rest is missing.]"],
    ["service", "mcp_call", long + "\n[Cut here for length. Ask the tool for less at a time.]"],
  ]) {
    receive({ type: "tool_call", callId, name, input: { server: "Test", tool: "read" } });
    receive({ type: "tool_result", callId, ok: true, output });
  }
  receive({ type: "done", stopReason: "completed" });
  expect(result.mock.calls[0][0].sources).toMatchObject([
    { kind: "url", text: long, truncated: false },
    { kind: "url", text: "Beginning", truncated: true },
    { kind: "service", text: long, truncated: true },
  ]);
});

it("only treats matched successful reads as receipts, never a search or a model assertion", () => {
  const result = vi.fn();
  const { receive } = investigationEvents(new AbortController().signal, result, vi.fn());
  const fetched = "URL: https://example.org/\nTitle: Evaluation\n---\nLines 1-1 of 1 (the whole page)\n\nPrecision fell.";
  receive({ type: "tool_result", callId: "missing", ok: true, output: fetched });
  for (const name of ["web_search", "web_fetch", "research"]) {
    receive({ type: "tool_call", callId: name, name, input: {} });
    receive({ type: "tool_result", callId: name, ok: true, output: fetched });
  }
  receive({ type: "tool_call", callId: "fail", name: "read_notes", input: { ids: ["A"] } });
  receive({ type: "tool_result", callId: "fail", ok: false, output: "Denied." });
  receive({ type: "text_delta", text: "I found a second source." });
  receive({ type: "done", stopReason: "completed" });
  expect(result.mock.calls[0][0]).toMatchObject({
    sources: [{ text: "Precision fell.", origin: "https://example.org/" }],
    failures: ["read_notes failed: Denied."],
  });
});
