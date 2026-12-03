// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { TranscriptItem } from "../../../context/AgentContext";
import { NoteFindingsView } from "./NoteFindings";
import { AgentTurnChanges } from "../AgentTurnChanges";
import { fileChange } from "../../../lib/agent/turnChanges";

const read: TranscriptItem = {
  id: "run:cmd",
  type: "tool",
  name: "shell_command",
  input: { command: "sed -n 40,55p bin/chatgsd.js", cwd: "/repo/npm/chatgsd" },
  ok: true,
  output: '  const opened = spawnSync("open", ["-a", app, ...files], { stdio: "inherit" });',
};

function render(node: React.ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(node));
  return {
    host,
    done: () => {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

it("separates what the note says, what a read in this chat showed, and what stays open", () => {
  const onShow = vi.fn();
  const { host, done } = render(
    <NoteFindingsView
      items={[read]}
      located={(quote) => quote === "Apple Silicon Macs only."}
      onShow={onShow}
      findings={[
        { claim: "Only Apple Silicon is supported.", quote: "Apple Silicon Macs only.", source: null },
        {
          claim: "A file argument installs first, then opens.",
          quote: null,
          source: { path: "npm/chatgsd/bin/chatgsd.js", line: 51, excerpt: 'const opened = spawnSync("open", ["-a", app, ...files], { stdio: "inherit" });' },
        },
        {
          claim: "It retries a failed download.",
          quote: null,
          source: { path: "npm/chatgsd/lib/install.js", line: 12, excerpt: "await retry(download)" },
        },
        { claim: "Where the error is shown.", quote: null, source: null },
      ]}
    />,
  );
  try {
    const items = [...host.querySelectorAll(".note-finding")];
    expect(items[0].querySelector(".note-finding-quote")!.getAttribute("title")).toBe("Show in note");
    const peek = items[1].querySelector(".note-peek")!;
    expect(peek.querySelector(".note-peek-head b")!.textContent).toBe("bin/chatgsd.js");
    expect(peek.textContent).toContain("read in this chat");
    expect(peek.querySelector(".note-peek-line.cited")!.textContent).toContain("51");
    // A citation nothing in this chat returned is flagged, not trusted.
    expect(items[2].textContent).toContain("not in anything this chat read");
    expect(items[3].textContent).toContain("Not settled by the note");
    act(() => (host.querySelector(".note-finding-quote") as HTMLElement).click());
    expect(onShow).toHaveBeenCalledWith("Apple Silicon Macs only.");
  } finally {
    done();
  }
});

it("lists each file the turn changed outside the notes and warns that commands leave no diff", () => {
  const { host, done } = render(
    <AgentTurnChanges
      turn={2}
      items={[read]}
      changes={[fileChange("/repo/npm/chatgsd/README.md", { format: "text", before: "a\nb", after: "a\nc" })]}
    />,
  );
  try {
    expect(host.querySelector("summary")!.textContent).toBe("Changes this turn1 change");
    expect(host.querySelector("h3")!.textContent).toBe("/repo/npm/chatgsd/README.md");
    expect(host.textContent).toContain("Commands also ran this turn. Files they changed aren't listed here.");
  } finally {
    done();
  }
});
