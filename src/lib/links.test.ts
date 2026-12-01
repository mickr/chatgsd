import { describe, expect, it } from "vitest";
import {
  AGENT_PROJECT_LINK_PREFIX,
  isAllowedExternalUrl,
  isLocalDocumentLink,
  normalizeEditorLinkUrl,
  restoreAgentLinkHref,
  transformAgentLinkUrl,
} from "./links";

describe("isLocalDocumentLink", () => {
  it("recognizes markdown file paths, file:// URLs, and project: IDs", () => {
    for (const href of [
      "metadata-cdui-integration-plan.md",
      "2026-12-01/metadata-cdui-integration-plan.md",
      "docs/architecture/module-federation.md",
      "./other.md",
      "../other.markdown",
      "./extensionless-note",
      "../meeting-notes",
      "~/code/Work Notes/2026-12-01/plan.md",
      "/Users/mickryan/code/Work Notes/2026-12-01/plan.md",
      "/Users/mickryan/code/Work%20Notes/2026-12-01/plan.md#phase-1",
      "/Users/mickryan/code/Work%20Notes/2026-12-01/plan.md:42",
      "metadata-cdui-integration-plan.md:12:4",
      "file:///Users/mickryan/code/Work%20Notes/2026-12-01/plan.md",
      "file://localhost/Users/mickryan/plan.md#overview",
      "project:Work Notes/Work Notes/2026-12-01/plan",
      "project:Docs/handbook/guides/style.md",
      "C:\\Users\\mick\\notes\\plan.md",
    ]) {
      expect(isLocalDocumentLink(href), href).toBe(true);
    }
  });

  it("rejects web URLs, anchors, non-markdown files, and unsafe schemes", () => {
    for (const href of [
      "",
      "   ",
      "#section-heading",
      "https://example.com",
      "https://example.md/page",
      "http://localhost:3000/foo.md",
      "mailto:user@example.com",
      "example.com",
      "www.example.md",
      "//example.com/plan.md",
      "javascript:alert(1)",
      "data:text/markdown,#hi",
      "file:///etc/passwd",
      "file:///Users/mick/script.sh",
      "/Users/mick/app/webpack.common.js",
      "./package.json",
      "webpack/webpack.common.js",
      "project:",
    ]) {
      expect(isLocalDocumentLink(href), href).toBe(false);
    }
  });
});

describe("normalizeEditorLinkUrl", () => {
  it("preserves local markdown links, anchors, and explicit schemes", () => {
    expect(normalizeEditorLinkUrl("metadata-cdui-integration-plan.md")).toBe(
      "metadata-cdui-integration-plan.md",
    );
    expect(normalizeEditorLinkUrl("./other.md")).toBe("./other.md");
    expect(normalizeEditorLinkUrl("/Users/mick/plan.md")).toBe(
      "/Users/mick/plan.md",
    );
    expect(normalizeEditorLinkUrl("file:///Users/mick/plan.md")).toBe(
      "file:///Users/mick/plan.md",
    );
    expect(normalizeEditorLinkUrl("project:Docs/handbook/readme")).toBe(
      "project:Docs/handbook/readme",
    );
    expect(normalizeEditorLinkUrl("#overview")).toBe("#overview");
    expect(normalizeEditorLinkUrl("mailto:test@example.com")).toBe(
      "mailto:test@example.com",
    );
  });

  it("prepends https:// for protocol-less web domains", () => {
    expect(normalizeEditorLinkUrl("example.com")).toBe("https://example.com");
    expect(normalizeEditorLinkUrl("github.com/org/repo")).toBe(
      "https://github.com/org/repo",
    );
  });
});

describe("isAllowedExternalUrl", () => {
  it("allows http, https, and mailto only", () => {
    expect(isAllowedExternalUrl("https://example.com")).toBe(true);
    expect(isAllowedExternalUrl("http://example.com")).toBe(true);
    expect(isAllowedExternalUrl("mailto:hi@example.com")).toBe(true);
    expect(isAllowedExternalUrl("file:///tmp/a.md")).toBe(false);
    expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedExternalUrl("metadata-cdui-integration-plan.md")).toBe(false);
  });
});

describe("transformAgentLinkUrl & restoreAgentLinkHref", () => {
  it("rewrites file:// markdown links and project: links so @pierre/words preserves them", () => {
    expect(
      transformAgentLinkUrl(
        "file:///Users/mick/Work%20Notes/plan.md#top",
        "href",
      ),
    ).toBe("/Users/mick/Work%20Notes/plan.md#top");

    expect(
      transformAgentLinkUrl("file://localhost/Users/mick/plan.md", "href"),
    ).toBe("/Users/mick/plan.md");

    const projectHref = transformAgentLinkUrl(
      "project:Docs/handbook/guides/style",
      "href",
    );
    expect(projectHref).toBe(
      `${AGENT_PROJECT_LINK_PREFIX}Docs/handbook/guides/style`,
    );
    expect(restoreAgentLinkHref(projectHref!)).toBe(
      "project:Docs/handbook/guides/style",
    );

    expect(transformAgentLinkUrl("plan.md:42", "href")).toBe("./plan.md:42");
    expect(transformAgentLinkUrl("C:\\Users\\mick\\plan.md", "href")).toBe(
      "/C:/Users/mick/plan.md",
    );
  });

  it("does not rewrite unsafe or non-markdown file:// links", () => {
    expect(transformAgentLinkUrl("file:///etc/passwd", "href")).toBe(
      "file:///etc/passwd",
    );
    expect(transformAgentLinkUrl("javascript:alert(1)", "href")).toBe(
      "javascript:alert(1)",
    );
  });
});
