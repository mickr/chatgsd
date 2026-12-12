import { beforeEach, expect, it, vi } from "vitest";
import { checkEvidence } from "./evidence";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
beforeEach(() => { invoke.mockReset(); });

const pairs = Array.from({ length: 5 }, (_, i) => ({ claim: `Claim ${i}`, passage: `Passage ${i}` }));

it("keeps evidence ordered across bounded native requests scoped to one profile", async () => {
  invoke.mockResolvedValueOnce(["supports", "unknown", "contradicts", "tooLong"]).mockResolvedValueOnce(["unknown"]);
  const result = await checkEvidence("profile", pairs, new AbortController().signal);
  expect(result).toEqual(["supports", "unknown", "contradicts", "tooLong", "unknown"]);
  expect(invoke.mock.calls).toEqual([
    ["evidence_check", { token: "profile", pairs: pairs.slice(0, 4) }],
    ["evidence_check", { token: "profile", pairs: pairs.slice(4) }],
  ]);
});

it("rejects incomplete or malformed native results without assigning later verdicts to earlier claims", async () => {
  for (const response of [["supports"], ["supports", "unknown", "supports", "not-a-label"], null]) {
    invoke.mockResolvedValueOnce(response);
    await expect(checkEvidence("one", pairs, new AbortController().signal)).rejects.toThrow("Incomplete");
  }
});

it("drops in-flight answers and skips subsequent batches after Stop", async () => {
  const cancel = new AbortController();
  invoke.mockImplementationOnce(async () => {
    cancel.abort();
    return ["supports", "supports", "supports", "supports"];
  });
  await expect(checkEvidence("one", pairs, cancel.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(invoke).toHaveBeenCalledTimes(1);
});
