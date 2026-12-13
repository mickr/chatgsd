import { expect, it, vi } from "vitest";
import { runSwarm, swarmProblem, workerTasks, type WorkerState } from "./swarm";
import type { InvestigationReply, ResearchRoute, Source } from "./types";

const page: Source = { id: "a", kind: "url", title: "Test report", origin: "https://example.org/trial",
  capturedAt: "2026-12-12", text: "In the pilot, three out of five checks succeeded." };
const workers = (models: string[]) => models.map((model, index) => ({ model, task: workerTasks[index] }));
const reply = (name: string, citations: unknown[] = [{ ref: "P1.1" }], sources: Source[] = []): InvestigationReply => ({
  text: JSON.stringify({ findings: [{ text: name, citations }], gaps: [] }), sources, failures: [],
});
const base = () => ({
  question: "How reliable was the pilot?", lead: "omlx:a", web: false, sources: [page],
  signal: new AbortController().signal, progress: vi.fn<(states: WorkerState[]) => void>(),
});

it("batches the same local model, including Pi, while hosted readers fill free slots", async () => {
  const pending: { model: string; task: string; finish: (reply: InvestigationReply) => void }[] = [];
  const common = base();
  const staff = workers(["omlx:a", "omlx:b", "pi-omlx:b", "er:deepseek-v4p1-flash", "omlx:a"]);
  const done = runSwarm({ ...common, workers: staff, dispatch: async (prompt, route) => new Promise(finish => {
    const { task } = JSON.parse(prompt.split("\n").pop()!);
    pending.push({ model: route.model, task, finish });
  }) });
  expect(pending.map(p => p.model)).toEqual(["omlx:b", "pi-omlx:b", "er:deepseek-v4p1-flash"]);
  const complete = (i: number) => pending[i].finish(reply(pending[i].task));
  complete(1);
  await vi.waitFor(() => expect(common.progress.mock.calls[common.progress.mock.calls.length - 1][0][2].status).toBe("ready"));
  expect(pending).toHaveLength(3);
  complete(0);
  await vi.waitFor(() => expect(pending).toHaveLength(5));
  complete(4); complete(2); complete(3);
  const result = await done;
  expect(result.reports.map(w => w.findings[0].text)).toEqual(staff.map(w => w.task));
  expect(result.sources).toEqual([page]);
  for (const [states] of common.progress.mock.calls) expect(states.filter(w => w.status === "working").length).toBeLessThanOrEqual(3);
});

it("keeps two jobs on the same Flash model distinct and collapses duplicate page receipts to one source", async () => {
  const model = "er:deepseek-v4p1-flash";
  const targets: ResearchRoute[] = [];
  const done = await runSwarm({ ...base(), lead: model, sources: [], workers: workers([model, model]), web: true,
    dispatch: async (_prompt, route) => {
      targets.push(route);
      return reply("Possible lead", [{ sourceId: null, quote: page.text }], [{ ...page, id: "read-" + targets.length }]);
    } });
  expect(targets).toHaveLength(2);
  expect(targets[0]).toEqual({ model, web: true, swarmId: expect.any(String) });
  expect(targets[1]).toEqual(targets[0]);
  expect(done.sources.map(s => s.id)).toEqual(["read-1"]);
  for (const w of done.reports) expect(w.findings[0].citations).toEqual([{ sourceId: "read-1", quote: page.text }]);
});

it("keeps each worker's sources private until synthesis and rejects nonexistent passage references", async () => {
  let read = 0;
  const result = await runSwarm({ ...base(), workers: workers(["omlx:small", "er:test"]), web: true,
    dispatch: async (prompt, route) => {
      expect(prompt).not.toContain("Another worker's observation");
      expect(prompt).not.toContain("private query string");
      if (route.model === "omlx:small") {
        expect(route.web).toBe(false);
        return reply("Another worker's observation", [{ ref: "P9.2" }]);
      }
      expect(route.web).toBe(true);
      read++;
      return reply("A real quote");
    } });
  expect(read).toBe(1);
  expect(result.reports[0].findings[0].citations).toEqual([]);
  expect(result.reports[0].gaps[0]).toContain("could not be matched");
  expect(result.reports[1].findings[0].citations[0].quote).toEqual(page.text);
});

it("withholds malformed output, records partial failure, and never delegates a failed task to a different model", async () => {
  const dispatch = vi.fn().mockResolvedValueOnce(reply("Only good result"))
    .mockResolvedValueOnce({ text: "this is not a response", sources: [], failures: [] })
    .mockRejectedValue(new Error("untrusted detail"));
  const result = await runSwarm({ ...base(), workers: workers(["omlx:a", "omlx:a", "omlx:a"]), dispatch });
  expect(dispatch).toHaveBeenCalledTimes(4);
  expect(dispatch.mock.calls.every(call => call[1].model === "omlx:a")).toBe(true);
  expect(result.reports.map(w => !!w.failed)).toEqual([false, true, true]);
  expect(JSON.stringify(result)).not.toContain("untrusted detail");
  await expect(runSwarm({ ...base(), workers: workers(["omlx:a", "omlx:a"]), dispatch })).rejects.toThrow("No workers");
});

it("repairs malformed local output once on the same model without resending it or retrying a paid worker", async () => {
  const common = base();
  const bad = { text: "Untrusted malformed output", sources: [], failures: [] };
  const dispatch = vi.fn().mockResolvedValueOnce(bad).mockResolvedValueOnce(bad).mockResolvedValueOnce(reply("Recovered"));
  const result = await runSwarm({ ...common, workers: workers(["pi-omlx:b", "er:flash"]), dispatch });
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(dispatch.mock.calls[2][1]).toEqual(dispatch.mock.calls[0][1]);
  expect(dispatch.mock.calls[2][0]).not.toContain(bad.text);
  expect(common.progress.mock.calls.some(([states]) => states[0].activity === "retry_format")).toBe(true);
  expect(result.reports[0].findings[0].text).toBe("Recovered");
  expect(result.reports[1].failed).toBe(true);
});

it("cancels in-flight reads immediately and never schedules queued work or updates after stop", async () => {
  const controller = new AbortController();
  const common = base();
  const dispatch = vi.fn().mockImplementation(() => new Promise(() => {}));
  const pending = runSwarm({ ...common, workers: workers(Array(8).fill("omlx:a")), signal: controller.signal, dispatch });
  const before = common.progress.mock.calls.length;
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(common.progress).toHaveBeenCalledTimes(before);
});

it("rejects invalid assignments before dispatch, including a local job relying on another worker’s web grant", () => {
  expect(swarmProblem([], false, false)).toBe("");
  expect(swarmProblem(workers(["er:a", "omlx:a"]), true, false)).toContain("Attach");
  expect(swarmProblem(workers(["er:a", "pi-omlx:a"]), true, false)).toContain("Attach");
  expect(swarmProblem(workers(["er:a"]), true, false)).toContain("2 to 8");
  expect(swarmProblem(workers(Array(9).fill("er:a")), true, false)).toContain("2 to 8");
  expect(swarmProblem([{ model: "er:a", task: " " }, ...workers(["er:b"])], true, true)).toContain("short task");
});
