import { afterEach, describe, expect, it, vi } from "vitest";
import ReadingLensProvider, { labels, roles } from "./provider.mjs";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readFileSync: (path, ...args) => String(path).endsWith("/agent/engineroom/state.json")
      ? JSON.stringify({ server_url: "https://gateway.invalid", session: { token: "disposable-test-token" } })
      : actual.readFileSync(path, ...args),
  };
});
afterEach(() => vi.unstubAllGlobals());
const reply = (content) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ content: JSON.stringify(content) }))));
const sentences = ["The backup might be incomplete.", "The restore finished without errors."];

describe("production indexed-reply parsing", () => {
  it("rejects a schema echo instead of scoring it as an empty selection", async () => {
    reply({ labels: [{ n: "number", label: "string" }] });
    await expect(labels(sentences, "Label these sentences")).rejects.toThrow("no labels object");
    reply({ roles: [{ n: "number", role: "string" }] });
    await expect(roles(sentences, "Find the main ideas")).rejects.toThrow("no roles object");
  });

  it("accepts an intentionally empty array as abstention", async () => {
    reply({ labels: [] });
    expect(await labels(sentences, "Label these sentences")).toEqual([null, null]);
    reply({ roles: [] });
    expect(await roles(sentences, "Find the main ideas")).toEqual([null, null]);
  });

  it("rejects replies containing only negative or fractional indices", async () => {
    reply({ labels: [{ n: -1, label: "hedge" }, { n: 1.5, label: "support" }] });
    await expect(labels(sentences, "Label these sentences")).rejects.toThrow("no labels object");
  });

  it("ignores zero and out-of-range indices without calling a numeric reply a schema echo", async () => {
    reply({ labels: [{ n: 0, label: "hedge" }, { n: 99, label: "support" }] });
    expect(await labels(sentences, "Label these sentences")).toEqual([null, null]);
  });

  it("ignores invalid values before taking the first valid label for an index", async () => {
    reply({ labels: [{ n: 1, label: "reported" }, { n: 1, label: {} }, { n: 1, label: "hedge" }, { n: 1, label: "claim" }, { n: "2", label: "support" }] });
    expect(await labels(sentences, "Label these sentences")).toEqual(["hedge", null]);
  });

  it("allows only the selected research vocabulary", async () => {
    reply({ labels: [{ n: 1, label: "claim" }, { n: 1, label: "concluded" }, { n: 2, label: "reported" }] });
    expect(await labels(sentences, "Research labels", undefined, "research")).toEqual(["concluded", "reported"]);
  });

  it("passes the research vocabulary through the public promptfoo entry point", async () => {
    reply({ labels: [{ n: 1, label: "claim" }, { n: 1, label: "reported" }] });
    const provider = new ReadingLensProvider({});
    const result = await provider.callApi("", { vars: { task: "labels", doc: "incident.md", vocabulary: "research" } });
    expect(result.error).toBeUndefined();
    expect(result.output.startsWith("[reported] ")).toBe(true);
  });

  it("ignores unknown roles without letting them block a later valid role", async () => {
    reply({ roles: [{ n: 1, role: "important" }, { n: 1, role: "main" }, { n: 1, role: "key_fact" }, { n: 2, role: "supporting" }] });
    expect(await roles(sentences, "Find the main ideas")).toEqual(["main", "supporting"]);
  });
});
