import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const digest = text => createHash("sha256").update(text).digest("hex");
const labels = ["supports", "unknown", "contradicts"];
const kinds = ["design", "incident", "assurance"];
const report = JSON.parse(read("./results.json"));
const agent = JSON.parse(read("./agent-results.json"));
const agentSplits = JSON.parse(read("./agent-splits.json"));
const rows = split => read(`./${split}.jsonl`).trim().split("\n").map(line => JSON.parse(line));

it("changes the evidence while keeping each generated assertion fixed", () => {
  const script = fileURLToPath(new URL("./examples/receipts.mjs", import.meta.url));
  const lines = execFileSync(process.execPath, [script], { encoding: "utf8" }).trim().split("\n").map(JSON.parse);
  expect(new Set(lines.map(item => item.id)).size).toBe(9);
  const claims = new Set(lines.map(item => item.claim));
  expect(claims.size).toBe(3);
  for (const claim of claims) {
    const scenarios = lines.filter(item => item.claim === claim);
    expect(scenarios.map(item => item.expected).sort()).toEqual([...labels].sort());
    expect(new Set(scenarios.map(item => item.passage)).size).toBe(3);
  }
});

it("ties the evidence results to the frozen examples and the head used by the app", () => {
  const base = "../../src-tauri/src/agent/evidence/";
  const headText = read(base + "head.json");
  const head = JSON.parse(headText);
  expect(digest(headText)).toBe(report.head_sha256);
  expect(agent.head_sha256).toBe(report.head_sha256);
  expect(agent.sha256).toEqual(agentSplits);
  expect(Object.keys(report.sha256).sort()).toEqual(["challenge", "contrasts", "final", "holdout", "train", "tuning"]);
  expect(Object.keys(agentSplits).sort()).toEqual(["agent-test", "agent-train", "agent-tuning"]);
  expect(head.revision).toBe(JSON.parse(read(base + "model.json")).revision);
  expect(head.train_sha256).toEqual({
    train: report.sha256.train,
    contrasts: report.sha256.contrasts,
    ...(head.recipe && { "agent-train": agentSplits["agent-train"] }),
  });
  const seen = new Set();
  const lens = JSON.parse(read("../../src-tauri/src/agent/lens_model/assumption.json"));
  const distil = "../reading-lens/distil/";
  expect(lens.train_sha256).toBe(digest(read(distil + "assumptions-train.tsv")));
  for (const name of ["assumptions-train", "security-labels", "security-holdout", "security-final"]) {
    for (const line of read(distil + name + ".tsv").trim().split("\n")) {
      const text = line.split("\t")[1].toLowerCase().trim().replace(/\s+/gu, " ");
      expect(seen.has(text), `${name} repeats a reading-lens sentence`).toBe(false);
      seen.add(text);
    }
  }
  for (const [split, hash] of Object.entries({ ...report.sha256, ...agentSplits })) {
    expect(digest(read(`./${split}.jsonl`))).toBe(hash);
    const examples = rows(split);
    if (split.startsWith("agent-")) {
      const counts = kinds.map(kind => examples.filter(row => row.kind === kind).length);
      expect(counts[0]).toBeGreaterThan(0);
      expect(new Set(counts).size).toBe(1);
    }
    const ids = new Set();
    for (const row of examples) {
      expect(kinds).toContain(row.kind);
      expect(row.id).toMatch(/^[a-z0-9_-]+$/i);
      expect(ids.has(row.id)).toBe(false);
      ids.add(row.id);
      for (const key of ["passage", ...labels]) {
        const text = row[key].toLowerCase().trim().replace(/\s+/gu, " ");
        expect(text).toBeTruthy();
        expect(seen.has(text), `${split}/${row.id}/${key} repeats another example`).toBe(false);
        seen.add(text);
      }
    }
  }
});

it.each([
  ["final", report, report.adapted.app],
  ["agent-test", agent, agent.app],
])("recomputes every %s count from individual judgments", (split, reference, scores) => {
  expect(reference.split).toBe(split);
  const examples = rows(split);
  expect(Object.keys(reference.app_verdicts).sort()).toEqual(examples.map(row => row.id).sort());
  for (const kind of [...kinds, "all"]) {
    const subset = examples.filter(row => kind === "all" || row.kind === kind);
    expect(subset).toHaveLength(kind === "all" ? 36 : 12);
    const totals = { correct: 0, total: 0, false_support: 0, true_support: 0, false_conflict: 0 };
    for (const { id } of subset) {
      const decisions = reference.app_verdicts[id];
      expect(decisions).toHaveLength(3);
      decisions.forEach((decision, i) => {
        expect(labels).toContain(decision);
        const right = decision === labels[i];
        totals.total++;
        if (right) totals.correct++;
        if (decision === "supports") totals[right ? "true_support" : "false_support"]++;
        if (!right && decision === "contradicts") totals.false_conflict++;
      });
    }
    if (split === "agent-test") {
      totals.true_conflict = subset.filter(row => reference.app_verdicts[row.id][2] === "contradicts").length;
    }
    expect(totals).toEqual(scores[kind]);
  }
});
