import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { resolveNoteReferences, semanticSearch } from "../../../services/semantic";
import type { WorkspaceProfile } from "../workspaceProfile";
import { changedPassages, completeReads, recheck, relatedCaptures, relatedNotes, sourceChoices } from "./sources";
import type { Source } from "./types";

vi.mock("../../../services/semantic", () => ({
  semanticSearch: vi.fn(),
  resolveNoteReferences: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const local: WorkspaceProfile = {
  token: "test", isolated: true, identity: null, projects: false, mcp: false, research: false, skills: false, computer: false,
};
const excerpt: Source = {
  id: "excerpt", title: "Intake", kind: "paste", text: "We attributed 7 reports to specific teams.", capturedAt: "today",
};
const passage = {
  docId: "pilot.md", source: "note" as const, title: "Pilot", startLine: 12, endLine: 14, totalLines: 17,
  section: null, relocated: true, exactExcerpt: "12: # Pilot\n13: \n14: No timings collected.",
};

describe("Ideas sources", () => {
  it("resolves paged reads to matching complete sources and never substitutes a changed page or a different origin", async () => {
    const url = { ...excerpt, kind: "url" as const, origin: "https://example.org/one", truncated: true, startLine: 8 };
    const full = { ...url, text: "Evidence. ".repeat(3000) + url.text, truncated: false, id: "full", startLine: 1 };
    const web = { ...local, research: true };
    const signal = new AbortController().signal;
    await expect(completeReads([url], [full], web, true, signal)).resolves.toEqual([full]);
    await expect(completeReads([url], [], local, true, signal)).resolves.toEqual([url]);
    await expect(completeReads([url], [], web, false, signal)).resolves.toEqual([url]);
    expect(invoke).not.toHaveBeenCalled();
    vi.mocked(invoke).mockResolvedValueOnce({ ...full, text: "Page updated." })
      .mockResolvedValueOnce({ ...full, origin: "https://example.org/other" }).mockResolvedValueOnce(full);
    await expect(completeReads([url], [], web, true, signal)).resolves.toEqual([url]);
    await expect(completeReads([url], [], web, true, signal)).resolves.toEqual([url]);
    await expect(completeReads([url], [], web, true, signal)).resolves.toEqual([full]);
  });

  beforeEach(() => { vi.resetAllMocks(); });

  it.each(["note", "project"] as const)("searches one whole %s per ID and spots a change beyond the original match", async kind => {
    const profile = { ...local, projects: true };
    const docId = kind === "project" ? "project:Specs/Scope" : "Scope";
    const hit = { ...passage, source: kind, docId, projectName: null, folderLabel: null, snippet: "Pilot", modified: 1, score: 1, anchor: "# Pilot" };
    vi.mocked(semanticSearch).mockResolvedValueOnce([hit, { ...hit, startLine: 15, anchor: "No timings" }]);
    const body = "# Pilot\n\n" + "Unrelated text\n".repeat(2100) + "7: No timings available.";
    let live = body;
    const resolve = async (tokens: Parameters<typeof resolveNoteReferences>[0]) => {
      expect(tokens).toHaveLength(1);
      const [token] = tokens;
      expect(token).toMatchObject({ docId, anchor: null, startLine: 1 });
      const lines = live.split("\n");
      const endLine = Math.min(token.endLine, lines.length);
      return [{ ...passage, docId, source: kind, token: token.token, startLine: 1, endLine, totalLines: lines.length,
        exactExcerpt: lines.slice(0, endLine).map((line, i) => `${i + 1}: ${line}`).join("\n") }];
    };
    vi.mocked(resolveNoteReferences).mockImplementation(resolve);
    const found = await relatedNotes("Pilot timings", "Open", profile);
    expect(found).toHaveLength(1);
    const [source] = found;
    expect(source).toMatchObject({ text: body, origin: docId, truncated: false, startLine: 1, endLine: 2103 });
    expect((await recheck(source, profile, false))?.id).toBe(source.id);
    live += "\nCorrection. The deadline is noon.";
    expect(await changedPassages([source], profile)).toEqual(["Pilot"]);
    const refreshed = await recheck(source, profile, false);
    expect(refreshed?.text).toBe(live);
    expect(refreshed?.id).not.toBe(source.id);
    expect(sourceChoices([], [refreshed!], [source], profile, [], [], []).selected).toEqual([refreshed]);
    expect(sourceChoices([], [refreshed!], [source], profile, [], [], [source.id])).toMatchObject({
      selected: [], reuseReport: false,
    });
  });

  it("upgrades an old range on revisit but rejects resolver aliases and revoked project IDs", async () => {
    const old: Source = { ...excerpt, kind: "note", origin: passage.docId, text: "No timings collected.", truncated: true,
      startLine: 14, endLine: 14 };
    const whole = { ...passage, token: old.id, startLine: 1, endLine: 3, totalLines: 3,
      exactExcerpt: "1: Pilot\n2: No timings collected.\n3: First session pending." };
    vi.mocked(resolveNoteReferences).mockResolvedValueOnce([whole]);
    await expect(recheck(old, local, false)).resolves.toMatchObject({
      text: "Pilot\nNo timings collected.\nFirst session pending.", truncated: false,
    });
    for (const mismatch of [{ docId: "renamed" }, { token: "different" }, { totalLines: 9 }]) {
      vi.mocked(resolveNoteReferences).mockResolvedValueOnce([{ ...whole, ...mismatch }]);
      await expect(recheck(old, local, false)).rejects.toThrow("unavailable");
    }
    const project = { ...old, kind: "project" as const, origin: "project:Specs/Scope" };
    expect(sourceChoices([], [project], [], local, [], [], []).selected).toEqual([]);
    await expect(recheck({ ...project, kind: "note" }, local, false)).resolves.toBeNull();
    await expect(changedPassages([project], local)).resolves.toEqual([project.title]);
  });

  it("keeps the complete recapture over a legacy prefix with the same digest, up to removal", async () => {
    const original: Source = { ...excerpt, kind: "url", origin: "https://example.org/test", truncated: true };
    const full = { ...original, text: original.text + " A later correction supersedes this.", truncated: false };
    vi.mocked(invoke).mockResolvedValueOnce(full);
    const refreshed = await recheck(original, { ...local, research: true }, true);
    expect(refreshed).toEqual(full);
    expect(sourceChoices([original], [], [refreshed!], local, [], [], []).selected).toEqual([full]);
    expect(sourceChoices([], [], [refreshed!], local, [], [], []).selected).toEqual([]);
  });

  it("recovers a match when a long question drowns out a related sentence", async () => {
    const hit = { ...passage, projectName: null, folderLabel: null, snippet: "Pilot", modified: 1, score: 1, anchor: "# Pilot" };
    vi.mocked(semanticSearch).mockResolvedValueOnce([]).mockResolvedValueOnce([hit]).mockResolvedValueOnce([hit]);
    vi.mocked(resolveNoteReferences).mockImplementationOnce(async tokens => {
      expect(tokens).toHaveLength(1);
      return [{ ...passage, token: tokens[0].token }];
    });
    const [match] = await relatedNotes("Should we attach team ownership context to each report? I expect it will cut review time in half.", "open", local);
    expect(match.origin).toBe("pilot.md");
    const same = { ...match, id: "old-tool-id" };
    expect(sourceChoices([], [match], [same], local, [], [], [same.id])).toMatchObject({
      all: [same], selected: [], reuseReport: false,
    });
  });
  it("links a compact search anchor to the original blank lines without crossing workspace grants", async () => {
    const hit = {
      ...passage, projectName: null, folderLabel: null, snippet: "Pilot", modified: 1, score: 1,
      anchor: "# Pilot\nNo timings collected.",
    };
    vi.mocked(semanticSearch).mockResolvedValueOnce([hit, { ...hit, docId: "open.md" }, { ...hit, source: "project" }]);
    vi.mocked(resolveNoteReferences).mockImplementationOnce(async tokens => {
      expect(tokens.map(token => token.docId)).toEqual(["pilot.md"]);
      return [{ ...passage, token: tokens[0].token }];
    });
    const [source] = await relatedNotes("Timings", "open.md", local);
    expect(semanticSearch).toHaveBeenCalledWith("Timings", expect.objectContaining({ scope: "notes" }));
    expect(source).toMatchObject({ text: "# Pilot\n\nNo timings collected.", startLine: 12, endLine: 14 });
    vi.mocked(resolveNoteReferences).mockResolvedValueOnce([{ ...passage, token: source.id, startLine: 16, endLine: 18 }]);
    await expect(changedPassages([source], local)).resolves.toEqual([]);
    vi.mocked(resolveNoteReferences).mockResolvedValueOnce([{ ...passage, token: source.id, exactExcerpt: "12: Timings updated." }]);
    await expect(changedPassages([source], local)).resolves.toEqual(["Pilot"]);
    vi.mocked(resolveNoteReferences).mockRejectedValueOnce(new Error("gone"));
    await expect(changedPassages([source], local)).resolves.toEqual(["Pilot"]);
  });

  it("will not restore excluded, forgotten or revoked sources through previous prose", async () => {
    const project = { ...excerpt, id: "project", kind: "project" as const, origin: "project:dir/a.md" };
    const service = { ...excerpt, id: "service", kind: "service" as const };
    const matches = relatedCaptures("Reports for teams", [excerpt]);
    expect(matches[0].shared).toEqual(["reports", "teams"]);
    expect(sourceChoices([excerpt], [], [excerpt], local, matches, [], [])).toMatchObject({ selected: [excerpt], reuseReport: true });
    expect(sourceChoices([excerpt], [], [excerpt], local, matches, [], ["excerpt"])).toMatchObject({ selected: [], reuseReport: false });
    expect(sourceChoices([], [], [excerpt, project, service], local, [], [], [])).toEqual({ all: [], selected: [], reuseReport: false });
    expect(sourceChoices([], [], [service], { ...local, mcp: true }, [], [], [])).toEqual({ all: [service], selected: [], reuseReport: false });
    await expect(recheck(project, local, true)).resolves.toBeNull();
  });
});
