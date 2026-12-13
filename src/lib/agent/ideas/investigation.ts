import type { AgentEvent } from "../../../services/agent";
import type { InvestigationActivity, InvestigationReply, Source } from "./types";

type ToolCall = Extract<AgentEvent, { type: "tool_call" }>;

const PAGE_CUT = "\n\n[The page was longer than ChatGSD reads; the rest is missing.]";
const SERVICE_CUT = "\n[Cut here for length. Ask the tool for less at a time.]";

function sourceFor(call: ToolCall, output: string): Source | null {
  const input = call.input as Record<string, unknown> | null;
  const common = { id: crypto.randomUUID(), capturedAt: new Date().toISOString() };
  if (call.name === "web_fetch") {
    const page = /^URL: (https?:\/\/[^\s]+)\n(?:Title: (.*)\n)?---\n([\s\S]+)$/.exec(output);
    if (!page) return null;
    const cut = page[3].endsWith(PAGE_CUT);
    const excerpt = readExcerpt(cut ? page[3].slice(0, -PAGE_CUT.length) : page[3], cut);
    if (!excerpt) return null;
    return { ...common, kind: "url", title: page[2] || page[1], origin: page[1], ...excerpt };
  }
  if (call.name === "read_notes" && Array.isArray(input?.ids) && input.ids.length === 1) {
    const id = input.ids[0];
    const note = /^## (.+)\nID: (.+)\nModified: .+\n([\s\S]+)$/.exec(output);
    if (!note || typeof id !== "string" || note[2] !== id) return null;
    const excerpt = readExcerpt(note[3]);
    if (!excerpt) return null;
    return { ...common, kind: id.startsWith("project:") ? "project" : "note",
      title: note[1], origin: id, ...excerpt };
  }
  if (call.name === "mcp_call" && input?.server && input.tool && output.trim()) {
    // The response may itself be a page of results from the service.
    const text = output.endsWith(SERVICE_CUT) ? output.slice(0, -SERVICE_CUT.length) : output;
    if (!text.trim()) return null;
    return { ...common, kind: "service", title: `${input.server} · ${input.tool}`, text, truncated: true };
  }
  return null;
}

function readExcerpt(view: string, cut = false) {
  const match = /(?:^|\n)Lines (\d+)-(\d+) of (\d+)[^\n]*\n\n([\s\S]+)/.exec(view);
  if (!match?.[4].trim()) return null;
  const startLine = Number(match[1]), endLine = Number(match[2]);
  return { text: match[4].trim(), startLine, endLine, truncated: cut || startLine !== 1 || endLine !== Number(match[3]) };
}

export function investigationEvents(signal: AbortSignal, resolve: (value: InvestigationReply) => void,
  reject: (reason: Error) => void, activity?: InvestigationActivity) {
  const calls = new Map<string, ToolCall>();
  const reply: InvestigationReply = { text: "", sources: [], failures: [] };
  return {
    signal, reject,
    receive(event: AgentEvent) {
      switch (event.type) {
        case "tool_call":
          reply.text = "";
          activity?.(event.name);
          calls.set(event.callId, event);
          break;
        case "tool_result": {
          const call = calls.get(event.callId);
          if (!call) return;
          calls.delete(event.callId);
          if (!event.ok) {
            reply.failures.push(`${call.name} failed: ${event.output.slice(0, 180)}`);
            return;
          }
          const source = sourceFor(call, event.output);
          if (source && reply.sources.length < 16) {
            reply.sources.push(source);
            activity?.(call.name, source);
          }
          break;
        }
        case "subagent":
          activity?.(event.name);
          break;
        case "text_delta":
          reply.text += event.text;
          break;
        case "error":
          reject(new Error(event.message));
          break;
        case "done":
          if (event.stopReason === "completed" && !signal.aborted) resolve(reply);
          else reject(new DOMException("Investigation stopped.", "AbortError"));
      }
    },
  };
}
