// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentDocumentProvider } from "../../context/AgentDocumentContext";
import { AgentMarkdown } from "./AgentMarkdown";

const invoke = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

// Mock @pierre/words' React wrapper while faithfully running `urlTransform`
// so tests stay fast in jsdom without loading WebAssembly.
vi.mock("@pierre/words/react", () => ({
  Markdown: ({
    children,
    urlTransform,
    onClickCapture,
    className,
  }: {
    children?: string;
    urlTransform?: (url: string, key: "href" | "src") => string | null | undefined;
    onClickCapture?: React.MouseEventHandler<HTMLDivElement>;
    className?: string;
  }): ReactNode => {
    const text = typeof children === "string" ? children : "";
    const parts: ReactNode[] = [];
    const linkRe = /\[([^\]]+)\]\(([^)]+)\)/g;
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = linkRe.exec(text)) !== null) {
      if (match.index > last) parts.push(text.slice(last, match.index));
      const [, label, rawHref] = match;
      const transformed = urlTransform ? urlTransform(rawHref, "href") : rawHref;
      // Emulate @pierre/words' defaultUrlTransform scheme gate.
      const allowed =
        transformed &&
        !/^(?:file|javascript|data|project):/i.test(transformed)
          ? transformed
          : "";
      parts.push(
        <a key={match.index} href={allowed}>
          {label}
        </a>,
      );
      last = match.index + match[0].length;
    }
    if (last < text.length) parts.push(text.slice(last));
    return (
      <div className={className} onClickCapture={onClickCapture}>
        {parts}
      </div>
    );
  },
}));

vi.mock("@pierre/words/highlights", () => ({
  createHighlightsPlugin: () => ({}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  invoke.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function renderReply(text: string, currentPath = "/Users/mick/notes/current.md") {
  act(() => {
    root.render(
      <AgentDocumentProvider
        value={{
          currentNote: {
            id: "current",
            title: "Current",
            content: "",
            path: currentPath,
            modified: 0,
          },
          notesFolder: "/Users/mick/notes",
          selectNote: vi.fn(),
        }}
      >
        <AgentMarkdown text={text} />
      </AgentDocumentProvider>,
    );
  });
}

function clickLink(label: string) {
  const link = [...container.querySelectorAll("a")].find(
    (el) => el.textContent === label,
  );
  expect(link, `link "${label}" should exist`).toBeTruthy();
  act(() => {
    link!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

describe("AgentMarkdown link handling", () => {
  it.each([{ streaming: true }, { stopped: true }])("blocks links in an unfinished reply %o", flags => {
    act(() => root.render(<AgentMarkdown {...flags} text="[link](https://example.org)" />));
    clickLink("link");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("opens relative, absolute, file://, and project: markdown links in ChatGSD", () => {
    renderReply(
      [
        "Created [metadata-cdui-integration-plan.md](metadata-cdui-integration-plan.md)",
        "and [abs](/Users/mick/Work%20Notes/2026-12-01/plan.md)",
        "and [file](file:///Users/mick/Work%20Notes/2026-12-01/plan.md)",
        "and [proj](project:Docs/handbook/guides/style)",
      ].join(" "),
    );

    clickLink("metadata-cdui-integration-plan.md");
    expect(invoke).toHaveBeenLastCalledWith("open_markdown_link", {
      href: "metadata-cdui-integration-plan.md",
      basePath: "/Users/mick/notes/current.md",
    });

    clickLink("abs");
    expect(invoke).toHaveBeenLastCalledWith("open_markdown_link", {
      href: "/Users/mick/Work%20Notes/2026-12-01/plan.md",
      basePath: "/Users/mick/notes/current.md",
    });

    clickLink("file");
    expect(invoke).toHaveBeenLastCalledWith("open_markdown_link", {
      href: "/Users/mick/Work%20Notes/2026-12-01/plan.md",
      basePath: "/Users/mick/notes/current.md",
    });

    clickLink("proj");
    expect(invoke).toHaveBeenLastCalledWith("open_markdown_link", {
      href: "project:Docs/handbook/guides/style",
      basePath: "/Users/mick/notes/current.md",
    });
  });

  it("keeps external links on open_url_safe and blocks unsafe or non-markdown local links", () => {
    renderReply(
      "See [Web](https://example.com), [Bad](javascript:alert(1)), and [Passwd](file:///etc/passwd).",
    );

    clickLink("Web");
    expect(invoke).toHaveBeenCalledExactlyOnceWith("open_url_safe", {
      url: "https://example.com",
    });

    invoke.mockClear();
    clickLink("Bad");
    clickLink("Passwd");
    expect(invoke).not.toHaveBeenCalled();
  });
});
