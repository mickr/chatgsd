import { describe, expect, it } from "vitest";
import {
  cardActions,
  leavesModeOpen,
  risksInMap,
  workThroughRisksInstruction,
  workThroughRisksLabel,
} from "./actions";

describe("cardActions", () => {
  it("offers Address risk and Check if covered on risk marks, and appends Address risk when a role overlaps a risk", () => {
    const riskOnly = cardActions({
      mark: { kind: "risk", block: 0, start: 0, end: 20, certainty: "solid" },
      passageText: "Rollback is untested under load.",
      place: 3,
    });
    expect(riskOnly.map((a) => [a.id, a.label, a.mode, a.variant])).toEqual([
      ["address-risk", "Address risk", "interview", "primary"],
      ["check-risk-covered", "Check if covered", "discuss", "secondary"],
    ]);

    const roleWithRisk = cardActions({
      mark: { kind: "role", block: 0, start: 0, end: 20, role: "cornerstone", certainty: "solid" },
      secondaryMark: { kind: "risk", block: 0, start: 0, end: 20, certainty: "dotted" },
      passageText: "Legacy ledger peaks at 4.2 s.",
      place: 2,
    });
    expect(roleWithRisk.map((a) => a.label)).toEqual(["Find backing", "Strengthen", "Address risk"]);
  });

  it("offers Lead with this for a buried main point and Stress-test point when already at the top", () => {
    const topMain = cardActions({
      mark: { kind: "role", block: 0, start: 0, end: 20, role: "main", certainty: "solid" },
      passageText: "Move checkout to the new ledger service.",
      place: 0,
    });
    expect(topMain.map((a) => [a.label, a.mode, a.attachSelection])).toEqual([
      ["Stress-test point", "discuss", undefined],
    ]);

    const buriedMain = cardActions({
      mark: { kind: "role", block: 4, start: 0, end: 20, role: "main", certainty: "solid" },
      passageText: "Move checkout to the new ledger service.",
      place: 6,
    });
    expect(buriedMain.map((a) => [a.label, a.mode, a.attachSelection])).toEqual([
      ["Lead with this", "lead", false],
    ]);
  });

  it("maps actionable meaning labels and unchecked figures to targeted sidebar modes", () => {
    const forMeaning = (label: "assumption" | "question" | "hedge" | "padding" | "commitment" | "recommendation") =>
      cardActions({
        mark: { kind: "meaning", block: 0, start: 0, end: 20, label, certainty: "solid" },
        passageText: "Sample line.",
        place: 1,
      }).map((a) => [a.label, a.mode]);

    expect(forMeaning("assumption")).toEqual([
      ["Check assumption", "research"],
      ["State why it holds", "interview"],
    ]);
    expect(forMeaning("question")).toEqual([
      ["Answer from context", "discuss"],
      ["Resolve in note", "interview"],
    ]);
    expect(forMeaning("hedge")).toEqual([
      ["Commit to claim", "edit"],
      ["Name the doubt", "interview"],
    ]);
    expect(forMeaning("padding")).toEqual([["Tighten", "tighten"]]);
    expect(forMeaning("commitment")).toEqual([["Add owner & date", "interview"]]);
    expect(forMeaning("recommendation")).toEqual([["Make actionable", "interview"]]);

    expect(
      cardActions({
        mark: { kind: "backing", block: 0, start: 0, end: 4, specific: "4.4%", verdict: "unknown", readId: null },
        passageText: "Churn fell to 4.4%.",
        place: 0,
      }).map((a) => a.label),
    ).toEqual(["Re-check source"]);

    expect(
      cardActions({
        mark: { kind: "backing", block: 0, start: 0, end: 4, specific: "4.4%", verdict: "missing", readId: null },
        passageText: "Churn fell to 4.4%.",
        place: 0,
      }),
    ).toEqual([]);
  });

  it("marks read-only modes closed and write/interview modes open", () => {
    expect(leavesModeOpen("discuss")).toBe(false);
    expect(leavesModeOpen("research")).toBe(false);
    expect(leavesModeOpen("suggest")).toBe(false);
    expect(leavesModeOpen("edit")).toBe(true);
    expect(leavesModeOpen("tighten")).toBe(true);
    expect(leavesModeOpen("interview")).toBe(true);
    expect(leavesModeOpen("lead")).toBe(true);
    expect(leavesModeOpen(undefined)).toBe(true);
  });
});

describe("workThroughRisks", () => {
  it("extracts only standing risks with their section headings and builds the batch triage prompt", () => {
    expect(workThroughRisksLabel(1)).toBe("Work through 1 risk");
    expect(workThroughRisksLabel(3)).toBe("Work through 3 risks");

    const risks = risksInMap([
      {
        heading: { pos: 1, level: 2, text: "Overview" },
        findings: [{ from: 5, to: 20, kinds: ["main"], certainty: "solid", text: "We ship Friday." }],
      },
      {
        heading: { pos: 25, level: 2, text: "Rollout" },
        findings: [
          { from: 30, to: 60, kinds: ["cornerstone", "risk"], certainty: "solid", text: "Rollback is untested." },
          { from: 65, to: 95, kinds: ["risk"], certainty: "dotted", text: "Webhooks lack idempotency keys." },
        ],
      },
    ]);

    expect(risks).toEqual([
      { section: "Rollout", text: "Rollback is untested." },
      { section: "Rollout", text: "Webhooks lack idempotency keys." },
    ]);

    const instruction = workThroughRisksInstruction(risks);
    expect(instruction).toContain("Work through the 2 open risks in this note:");
    expect(instruction).toContain("1. [Rollout] Rollback is untested.");
    expect(instruction).toContain("2. [Rollout] Webhooks lack idempotency keys.");
    expect(instruction).toContain("ask_user");
  });
});
