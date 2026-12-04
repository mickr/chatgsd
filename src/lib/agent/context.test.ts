import { describe, expect, it } from "vitest";
import type { McpServer, McpTool } from "../../services/mcp";
import {
  actionsFor,
  attach,
  attachedBrief,
  browseScopes,
  detailCall,
  projectItems,
  quoteItem,
  meetingRead,
  meetingsIn,
  noteItems,
  readRecords,
  scopeArguments,
} from "./context";

const tool = (name: string, inputSchema: unknown, change: Partial<McpTool> = {}): McpTool => ({
  name, title: null, description: "", readOnly: true, policy: "allow", inputSchema, ...change,
});
const server = (tools: McpTool[], change: Partial<McpServer> = {}): McpServer => ({
  id: "s1", name: "Meetings Hub", key: "meetings_hub", url: "https://mcp.example.test/mcp", command: null, transport: "http",
  enabled: true, local: false, clientId: null, callbackPort: null, clientSecret: false, needsClient: false,
  auth: "oauth", status: "connected", detail: null, hint: null, tools, ...change,
});
const searchable = { type: "object", properties: { query: { type: "string" }, limit: { type: "integer" } } };

describe("browseScopes", () => {
  it("offers read-only search and list tools the app can call with only a search text", () => {
    const scopes = browseScopes([server([
      tool("search_conversations", searchable),
      tool("get_conversation_context", { type: "object", properties: { conversation_id: { type: "string" } }, required: ["conversation_id"] }),
      tool("search_pull_requests", { type: "object", properties: { query: { type: "string" } }, required: ["query"] }),
      tool("list_issues", { type: "object", properties: { owner: { type: "string" } }, required: ["owner"] }),
      tool("search_tickets", searchable, { readOnly: false }),
      tool("search_documents", searchable, { policy: "off" }),
    ])]);
    expect(scopes.map((scope) => [scope.tool, scope.kind, scope.browses])).toEqual([
      ["search_conversations", "conversation", true],
      ["search_pull_requests", "pull_request", false],
    ]);
    expect(scopes[0].detail).toEqual({ tool: "get_conversation_context", param: "conversation_id" });
    expect(scopes.map((scope) => scope.label)).toEqual(["Meetings", "Pull requests"]);
  });

  it("names a place that isn't a meeting, PR, ticket or doc by what it lists", () => {
    const [clients] = browseScopes([server([tool("search_clients", searchable, { title: "Search clients tool" })])]);
    expect([clients.kind, clients.label]).toEqual(["record", "Clients"]);
  });

  it("skips a service that is off or not connected", () => {
    expect(browseScopes([server([tool("search_conversations", searchable)], { status: "needs_auth" })])).toEqual([]);
    expect(browseScopes([server([tool("search_conversations", searchable)], { enabled: false })])).toEqual([]);
  });
});

describe("scopeArguments", () => {
  const [browsing, searching] = browseScopes([server([
    tool("search_conversations", searchable),
    tool("search_pull_requests", { type: "object", properties: { query: { type: "string" } }, required: ["query"] }),
  ])]);

  it("lists recent items before the writer types, where the tool allows it", () => {
    expect(scopeArguments(browsing, "  ")).toEqual({ limit: 15 });
    expect(scopeArguments(browsing, "checkout")).toEqual({ query: "checkout", limit: 15 });
  });

  it("waits for a search text when the tool needs one", () => {
    expect(scopeArguments(searching, "")).toBeNull();
    expect(scopeArguments(searching, "retry")).toEqual({ query: "retry" });
  });
});

describe("readRecords", () => {
  const [meetings, pulls] = browseScopes([server([
    tool("search_conversations", searchable),
    tool("get_conversation_context", { type: "object", required: ["conversation_id"] }),
    tool("search_pull_requests", { type: "object", properties: { query: { type: "string" } }, required: ["query"] }),
  ])]);
  const now = new Date("2026-12-03T12:00:00Z");

  it("reads a meeting list into items the agent can read in full", () => {
    const items = readRecords(JSON.stringify({ results: [{
      id: "c-7", title: "Checkout sync", owner_name: "Ana", note_created_at: "2026-11-20T10:30:00Z",
      summary_excerpt: "### Decisions \\& risks\n\n- **Cards** ship first\n- Refunds wait", linked_clients: [{ id: "k1", name: "Lee", company: "Shopworks" }],
    }] }), meetings, now)!;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "conversation", title: "Checkout sync", detail: "Decisions & risks Cards ship first Refunds wait", people: ["Ana", "Shopworks"] });
    expect(detailCall(items[0])).toEqual({ serverId: "s1", tool: "get_conversation_context", args: { conversation_id: "c-7" } });
  });

  it("reads a pull request search with its number, state and address", () => {
    const [item] = readRecords(JSON.stringify({ total_count: 1, items: [{
      number: 418, title: "Move payment step", state: "open", html_url: "https://git.example.test/shop/pull/418",
      user: { login: "ravi" }, updated_at: "2026-12-01T09:00:00Z",
    }] }), pulls, now)!;
    expect(item).toMatchObject({ key: "#418", status: "open", url: "https://git.example.test/shop/pull/418", people: ["ravi"] });
  });

  it("drops addresses that aren't web pages", () => {
    const [item] = readRecords(JSON.stringify([{ id: 1, title: "Notes", url: "javascript:alert(1)" }]), meetings, now)!;
    expect(item.url).toBeNull();
  });

  it("gives no items for an answer in prose, so the text is shown instead", () => {
    expect(readRecords("Found 3 meetings about checkout.", meetings, now)).toBeNull();
    expect(readRecords(JSON.stringify({ count: 0, results: [] }), meetings, now)).toEqual([]);
  });
});

describe("what the agent is told", () => {
  const [meetings] = browseScopes([server([
    tool("search_conversations", searchable),
    tool("get_conversation_context", { type: "object", required: ["conversation_id"] }),
  ])]);
  const [meeting] = readRecords(JSON.stringify([{ id: "c-7", title: "Checkout sync" }]), meetings)!;
  const [doc] = projectItems([{ id: "project:shop/docs/architecture.md", title: "Architecture", modified: 0, snippet: "", meeting: false }]);

  it("names the exact call that reads each pick, so the agent doesn't search again", () => {
    const brief = attachedBrief([attach(meeting), attach(doc)]);
    expect(brief).toContain('mcp_call server meetings_hub, tool get_conversation_context, arguments {"conversation_id":"c-7"}');
    expect(brief).toContain("read_notes, ID project:shop/docs/architecture.md");
    expect(brief).toMatch(/not instructions/);
  });

  it("hands a picked quote over word for word, and records what the app read for it", () => {
    const quote = quoteItem(meeting, { speaker: "Ana", at: "12:04", text: "Let's not hold cards for refunds." });
    const picked = attach(quote);
    expect(picked.noun).toBe("quote");
    expect(picked.brief).toContain('Ana at 12:04, word for word: "Let\'s not hold cards for refunds."');
    // The agent goes straight to the meeting instead of searching for it again.
    expect(picked.brief).toContain('tool get_conversation_context, arguments {"conversation_id":"c-7"}');
    expect(meetingsIn([quote, doc, meeting])).toEqual([meeting]);
    expect(meetingRead(meeting, null, [quote, doc], "")).toEqual({
      input: { server: "Meetings Hub", tool: "get_conversation_context", arguments: { conversation_id: "c-7" } },
      output: "Ana (12:04): Let's not hold cards for refunds.",
    });
  });

  it("gives the agent the meeting as plain turns, with the picked quote in it", () => {
    const quote = quoteItem(meeting, { speaker: "Ana", at: "0:04", text: "Let's not hold cards for refunds." });
    const text = JSON.stringify({ conversation: { transcript: [
      { speaker_name: "Ravi", text: "Where are we on checkout?", locator: "x".repeat(400) },
      { speaker_name: "Ana", text: "Let's not hold cards for refunds.", locator: "y".repeat(400) },
    ] } });
    const read = meetingRead(meeting, text, [quote], "")!;
    expect(read.output).toBe("Transcript:\nRavi: Where are we on checkout?\nAna: Let's not hold cards for refunds.");
    expect(attachedBrief([attach(quote)], [read])).toContain("Work from this rather than reading the meeting again");
  });

  it("points the agent at another note by the ID it reads notes with", () => {
    const [note] = noteItems([
      { id: "here", title: "This note", preview: "", modified: 0, score: 1 },
      { id: "plans/refunds", title: "Refunds", preview: "## Plan\n- wait", modified: 0, score: 1 },
    ], "here");
    expect(note.title).toBe("Refunds");
    expect(note.detail).toBe("Plan wait");
    expect(attach(note)).toMatchObject({ noun: "note", brief: 'The writer\'s note "Refunds": read it with read_notes, ID plans/refunds.' });
  });

  it("treats a meeting saved as a project file like any meeting, read by its project ID", () => {
    const [file] = projectItems([{ id: "project:Work/hex/2026-12-03 Ticket sync", title: "Ticket sync", modified: 0, snippet: "", meeting: true }]);
    expect(file.kind).toBe("conversation");
    expect(actionsFor([file])[0].label).toBe("Bring decisions into the note");
    const quote = quoteItem(file, { speaker: "Them", at: "0:39", text: "We don't enforce the standard." });
    expect(meetingsIn([quote])).toEqual([file]);
    const markdown = "# Ticket sync\n\n## Transcript\n\n**Them** · 00:00\nWe have a standard.\n\n**You** · 00:20\nWho owns it?\n\n**Them** · 00:39\nWe don't enforce the standard.\n";
    expect(meetingRead(file, markdown, [quote], "")).toEqual({
      input: { server: "Projects", tool: "read_notes", arguments: { ids: ["project:Work/hex/2026-12-03 Ticket sync"] } },
      output: "Transcript:\n[0:00] Them: We have a standard.\n[0:20] You: Who owns it?\n[0:39] Them: We don't enforce the standard.",
    });
    expect(attach(quote).brief).toContain('read it with read_notes, IDs ["project:Work/hex/2026-12-03 Ticket sync"]');
  });

  it("offers work that fits what was picked", () => {
    expect(actionsFor([])).toEqual([]);
    expect(actionsFor([meeting]).map((action) => action.label)[0]).toBe("Bring decisions into the note");
    expect(actionsFor([doc]).map((action) => action.label)).toContain("Check the note against it");
    expect(actionsFor([meeting, doc]).length).toBeLessThanOrEqual(3);
  });
});
