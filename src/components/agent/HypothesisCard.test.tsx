// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { HypothesisCard } from "./HypothesisCard";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it("opens an existing claim and allows offline review, relinking and pausing", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const tracker = createRef<{ track(): void }>();
  const passage = { sourceId: "source", quote: "**Original**", claim: "Original" };
  const evidence = { date: "2026-12-01", url: "https://example.org", finding: "Mixed", stance: "unresolved" };
  const record = { ...passage, id: "old", created: evidence.date, linked: false,
    paused: false, evidence: [evidence, evidence], confidence: "", falsifier: "", reviewDate: "" };
  const records = [{ ...record, id: "new", claim: "Other", quote: "Other" }, record];
  vi.mocked(invoke).mockResolvedValue(records);
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent === label)!;
  try {
    await act(async () => root.render(<HypothesisCard ref={tracker} folder="notes" passage={() => passage} send={null} />));
    await act(async () => tracker.current!.track());
    expect(host.querySelector("select")?.value).toBe("old");
    expect(host.querySelector("small")?.textContent).toBe("Active · 1 source");
    expect(button("Challenge").disabled).toBe(true);
    host.querySelector<HTMLInputElement>("[name=confidence]")!.value = "low";
    await act(async () => button("Save review").click());
    expect(invoke).toHaveBeenLastCalledWith("agent_hypotheses", { folder: "notes", action: expect.objectContaining({ kind: "update", id: "old", confidence: "low" }) });
    passage.quote = "Revised";
    await act(async () => button("Relink to selection").click());
    expect(invoke).toHaveBeenLastCalledWith("agent_hypotheses", { folder: "notes", action: { kind: "relink", id: "old", sourceId: passage.sourceId, quote: passage.quote } });
    vi.mocked(invoke).mockResolvedValueOnce([{ ...record, paused: true }]);
    await act(async () => button("Pause").click());
    await act(async () => button("Resume").click());
    expect(invoke).toHaveBeenLastCalledWith("agent_hypotheses", { folder: "notes", action: expect.objectContaining({ id: "old", paused: false }) });
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
