import { expect, it, vi } from "vitest";
import { runWorker } from "./pi_worker.mjs";

const input = { id: "local-a", prompt: "Compare counts.", sources: ["The pilot counted seven records.", "Recount of seven records."] };
const endpoint = "http://127.0.0.1:8000/v1/chat/completions";

// Exercise the same adapter as the native app without Pi, Node credentials or a running model.
function harness(exercise) {
  const onSearch = vi.fn();
  const request = vi.fn();
  class Agent {
    constructor(options) { this.options = options; }
    async prompt(prompt) {
      const { initialState, streamFn } = this.options;
      expect(prompt).toBe(input.prompt);
      const turn = (model = initialState.model) => streamFn(model, { tools: initialState.tools }, {});
      const reply = await exercise(turn, initialState.tools);
      this.state = { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "{}" }], ...reply }] };
    }
  }
  const stream = (model, context, options) => ({ model, context, ...options });
  return { run: () => runWorker(input, { Agent, stream }, onSearch, request), request, onSearch };
}

it("limits Pi to three searches over attachments, followed by a tool-free response", async () => {
  const { run, onSearch, request } = harness(async (turn, tools) => {
    const first = turn();
    expect(first.model).toMatchObject({ id: input.id, provider: "omlx", baseUrl: "http://127.0.0.1:8000/v1" });
    expect(first.maxRetries).toBe(0);
    expect(tools.map(tool => tool.name)).toEqual(["search_sources"]);
    expect(() => first.fetch("https://example.org/elsewhere")).toThrow(/endpoint/);
    first.fetch(endpoint, { redirect: "follow" });
    first.onProviderStreamEvent({ model: input.id });
    const search = async phrase => JSON.parse((await tools[0].execute("call", { phrase })).content[0].text);
    expect(await search(" ")).toEqual([]);
    expect(await search("x".repeat(121))).toEqual([]);
    expect(await search("SEVEN")).toEqual(input.sources.map((quote, i) => ({ sourceId: "S" + (i + 1), quote })));
    expect(await search("absent")).toEqual([]);
    expect(await search("pilot")).toHaveLength(1);
    expect(await search("pilot")).toEqual([]);
    const last = turn();
    expect(last.context.tools).toEqual([]);
    expect(last.onPayload({}).response_format).toEqual({ type: "json_object" });
    last.onProviderStreamEvent({ model: input.id });
    expect(() => turn()).toThrow(/Invalid Pi turn/);
  });
  await expect(run()).resolves.toEqual({ model: input.id, text: "{}" });
  expect(request).toHaveBeenCalledExactlyOnceWith(endpoint, { redirect: "error" });
  expect(onSearch).toHaveBeenCalledTimes(3);
});

it.each([
  ["unrecognized model", turn => turn({ id: "other" })],
  ["different reply", turn => turn().onProviderStreamEvent({ model: "other" })],
  ["missing model", turn => { turn(); }],
  ["missing model before a tool", turn => { turn(); turn(); }],
  ["unverified second turn", turn => { turn().onProviderStreamEvent({ model: input.id }); turn(); }],
  ["length limit", turn => { turn().onProviderStreamEvent({ model: input.id }); return { stopReason: "length" }; }],
  ["no text", turn => { turn().onProviderStreamEvent({ model: input.id }); return { content: [] }; }],
  ["unexpected tool call", turn => { turn().onProviderStreamEvent({ model: input.id }); return { content: [{ type: "toolCall" }] }; }],
])("rejects an incomplete worker response (%s)", async (_label, exercise) => {
  const { run } = harness(exercise);
  await expect(run()).rejects.toThrow(/Pi|model/);
});
