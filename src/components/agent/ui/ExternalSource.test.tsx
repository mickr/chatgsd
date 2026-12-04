// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { AgentChanges, ScratchDocument } from "../../editor/AgentChanges";
import type { TranscriptItem } from "../../../context/AgentContext";
import { AgentDocumentProvider } from "../../../context/AgentDocumentContext";
import type { ExternalSource } from "../../../lib/agent/ui/externalSource";
import { ChatExternalSource, ExternalSourceView } from "./ExternalSource";
import { externalSourceProps } from "../../../lib/agent/ui/externalSource";

const mockAgent = { editor: null as Editor | null, conversation: { items: [] as TranscriptItem[] } };
vi.mock("../../../context/AgentContext", async () => {
  const actual = await vi.importActual<typeof import("../../../context/AgentContext")>("../../../context/AgentContext");
  return { ...actual, useAgent: () => mockAgent };
});

const meeting: TranscriptItem = {
  id: "call", type: "tool", name: "mcp_call", ok: true,
  input: { server: "notes", tool: "get_conversation_context", arguments: {} },
  output: JSON.stringify({ title: "Repo cleanup sync", url: "https://example.test/c/1",
    transcript: "Sam (14:05): Old fixture files must go before access.\nPriya (14:07): I'll pull them today." }),
};
const source: ExternalSource = {
  kind: "conversation", title: "Repo cleanup sync", key: null, url: "https://example.test/c/1", status: null,
  when: "Nov 18", people: ["Sam", "Priya"],
  moments: [
    { kind: "action", text: "Remove old fixture files", quote: "I'll pull them today.", speaker: "Priya", at: "14:07", owner: "Priya" },
    { kind: "quote", text: "Fixtures go first", quote: "Old fixture files must go before access.", speaker: "Sam", at: "14:05", owner: null },
    { kind: "quote", text: "Legal signed off", quote: "Legal has signed off.", speaker: "Sam", at: null, owner: null },
  ],
};

function render(node: React.ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(node));
  return { host, done: () => { act(() => root.unmount()); vi.unstubAllGlobals(); } };
}
const button = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent === text)!;

it("brings a meeting's moments into the note with their provenance, and won't attribute what nobody read", () => {
  const onAdd = vi.fn();
  const { host, done } = render(<ExternalSourceView source={source} items={[meeting]} onAdd={onAdd} />);
  try {
    const rows = [...host.querySelectorAll("li")];
    act(() => rows[0].querySelector("button")!.click());
    expect(onAdd).toHaveBeenLastCalledWith("- [ ] Remove old fixture files (Priya) · [Repo cleanup sync](https://example.test/c/1)");
    expect(rows[0].querySelector("button")!.textContent).toBe("Added");
    act(() => rows[1].querySelector("button")!.click());
    expect(onAdd).toHaveBeenLastCalledWith("> Old fixture files must go before access.\n>\n> — Sam, [Repo cleanup sync](https://example.test/c/1), 14:05");
    // A quote the service never returned is flagged and can't be added as anyone's words.
    expect(rows[2].textContent).toContain("not in anything this chat read");
    expect(rows[2].querySelector("button")!.disabled).toBe(true);
    act(() => button(host, "Add actions (1)").click());
    expect(onAdd).toHaveBeenLastCalledWith("- [ ] Remove old fixture files (Priya)\n\nFrom [Repo cleanup sync](https://example.test/c/1)");
    expect(host.querySelector("footer")!.textContent).toContain("From notes: get conversation context");
  } finally {
    done();
  }
});

it("won't link a source nothing in this chat returned", () => {
  const { host, done } = render(<ExternalSourceView source={{ ...source, title: "Invented meeting" }} items={[meeting]} onAdd={vi.fn()} />);
  try {
    expect(button(host, "Link in note").disabled).toBe(true);
    expect(host.querySelector("header button")).toBeNull();
    expect(host.textContent).toContain("Unchecked source");
  } finally {
    done();
  }
});

it("accepts only a web address as the source's link", () => {
  const card = { ...source, moments: [] };
  expect(externalSourceProps.safeParse(card).success).toBe(true);
  expect(externalSourceProps.safeParse({ ...card, url: "javascript:alert(1)" }).success).toBe(false);
  expect(externalSourceProps.safeParse({ ...card, url: "file:///etc/passwd" }).success).toBe(false);
});

it("vouches only for what a service or the app read, not for what the agent could have written itself", () => {
  const said = "Old fixture files must go before access.";
  const echoed: TranscriptItem[] = [
    { id: "shell", type: "tool", name: "shell_command", ok: true, input: { command: "printf x" }, output: `Repo cleanup sync\nSam (14:05): ${said}` },
    { id: "ticket", type: "tool", name: "mcp_call", ok: true,
      input: { server: "tracker", tool: "create_issue", arguments: { title: "Repo cleanup sync", body: said } },
      output: JSON.stringify({ title: "Repo cleanup sync", body: said }) },
  ];
  const quoted = (items: TranscriptItem[]) => {
    const { host, done } = render(<ExternalSourceView source={source} items={items} onAdd={vi.fn()} />);
    try {
      return [...host.querySelectorAll("blockquote")].find((quote) => quote.textContent?.includes(said))!.hasAttribute("data-unverified");
    } finally {
      done();
    }
  };
  expect(quoted(echoed)).toBe(true);
  // The writer quoting it in the context center is a read the app made, so it counts.
  expect(quoted([{ id: "picked", type: "tool", name: "context_read", ok: true,
    input: { server: "Meetings", tool: "get_conversation_context", arguments: { conversation_id: "c-1" } },
    output: `Summary: Repo cleanup sync\nSam (14:05): ${said}` }])).toBe(false);
});

it("enables Add buttons once the editor finishes loading the active note and places items into matching sections", () => {
  const editor = new Editor({
    extensions: [StarterKit, Markdown, TaskList, TaskItem.configure({ nested: true }), ScratchDocument, AgentChanges],
    contentType: "markdown",
    content: "# Plan\n\n## Action items\n\n- [ ] Check permissions\n\n## Notes\n\nGeneral context.",
  });
  mockAgent.editor = editor;
  mockAgent.conversation = { items: [meeting] };
  const note = { id: "plan", title: "Plan", content: editor.getMarkdown(), path: "/notes/plan.md", modified: 1 };
  const { host, done } = render(
    <AgentDocumentProvider value={{ currentNote: note, notesFolder: "/notes", selectNote: async () => {} }}>
      <ChatExternalSource props={source} />
    </AgentDocumentProvider>,
  );
  try {
    // Before Editor's layout effect sets scratchDocument.noteId, buttons start disabled.
    const firstRowBtn = host.querySelector("li button") as HTMLButtonElement;
    expect(firstRowBtn.disabled).toBe(true);

    // Editor finishes loading the note via transaction without changing the Editor instance reference.
    act(() => {
      editor.storage.scratchDocument = { noteId: "plan", title: "Plan", session: 1 };
      editor.view.dispatch(editor.state.tr.setMeta("addToHistory", false));
    });

    expect(firstRowBtn.disabled).toBe(false);
    act(() => firstRowBtn.click());
    expect(firstRowBtn.textContent).toBe("Added");
    expect(editor.getMarkdown()).toContain(
      "## Action items\n\n- [ ] Check permissions\n- [ ] Remove old fixture files (Priya) · [Repo cleanup sync](https://example.test/c/1)",
    );
  } finally {
    mockAgent.editor = null;
    done();
    editor.destroy();
  }
});
