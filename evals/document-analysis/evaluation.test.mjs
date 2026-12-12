import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const digest = text => createHash("sha256").update(text).digest("hex");
const labels = ["supports", "unknown", "contradicts"];
const kinds = ["design", "incident", "assurance"];
const report = JSON.parse(read("./results.json"));
const rows = split => read(`./${split}.jsonl`).trim().split("\n").map(line => JSON.parse(line));

it("ties the evidence results to the frozen examples and the head used by the app", () => {
  const base = "../../src-tauri/src/agent/evidence/";
  const headText = read(base + "head.json");
  const head = JSON.parse(headText);
  expect(digest(headText)).toBe(report.head_sha256);
  expect(head.revision).toBe(JSON.parse(read(base + "model.json")).revision);
  expect(head.train_sha256).toEqual({ train: report.sha256.train, contrasts: report.sha256.contrasts });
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
  for (const split of ["train", "contrasts", "tuning", "holdout", "challenge", "final"]) {
    expect(digest(read(`./${split}.jsonl`))).toBe(report.sha256[split]);
    const ids = new Set();
    for (const row of rows(split)) {
      expect(kinds).toContain(row.kind);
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

it("recomputes every reported app count from the 108 individual judgments", () => {
  expect(report.split).toBe("final");
  const examples = rows("final");
  expect(Object.keys(report.app_verdicts).sort()).toEqual(examples.map(row => row.id).sort());
  for (const kind of [...kinds, "all"]) {
    const subset = examples.filter(row => kind === "all" || row.kind === kind);
    expect(subset).toHaveLength(kind === "all" ? 36 : 12);
    const totals = { correct: 0, total: 0, false_support: 0, true_support: 0, false_conflict: 0 };
    for (const { id } of subset) {
      const decisions = report.app_verdicts[id];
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
    expect(totals).toEqual(report.adapted.app[kind]);
  }
});
