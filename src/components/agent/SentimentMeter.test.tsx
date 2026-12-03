// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SentimentMeterView, moodColor } from "./SentimentMeter";
import { agentMood } from "./InlineAgentActivity";

function meter(mood: Parameters<typeof SentimentMeterView>[0]["mood"]) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(<SentimentMeterView mood={mood} />));
  const el = host.querySelector<HTMLElement>('[role="meter"]')!;
  const result = {
    value: el.getAttribute("aria-valuenow"),
    text: el.textContent,
    strong: el.dataset.strong,
    at: el.style.getPropertyValue("--mood-at"),
    from: el.style.getPropertyValue("--mood-from"),
    span: el.style.getPropertyValue("--mood-span"),
  };
  act(() => root.unmount());
  vi.unstubAllGlobals();
  return result;
}

it("places the agent on the scale: right of neutral when pleased, left when concerned", () => {
  expect(
    meter({ expression: "pleased", sentiment: 0.6, intensity: 1 }),
  ).toEqual({
    value: "0.6",
    text: "Pleased",
    strong: "true",
    at: "80%",
    from: "50%",
    span: "30%",
  });
  expect(
    meter({ expression: "uncertain", sentiment: -0.3, intensity: 0.5 }),
  ).toEqual({
    value: "-0.3",
    text: "Unsure",
    strong: undefined,
    at: "35%",
    from: "35%",
    span: "15%",
  });
});

it("colors neutral grey and leans green or toward red as sentiment does", () => {
  expect(moodColor(0)).toBe("hsl(145 0% 58%)");
  expect(moodColor(0.8)).toBe("hsl(145 72% 58%)");
  expect(moodColor(-0.2)).toBe("hsl(42 23% 58%)");
  expect(moodColor(-1)).toBe("hsl(0 72% 58%)");
});

it("reads a failure as concern and a pause as neutral, whatever the agent last said", () => {
  const cheerful = {
    expression: "pleased",
    sentiment: 0.9,
    intensity: 1,
  } as const;
  expect(agentMood("error", cheerful)).toMatchObject({
    expression: "concerned",
    sentiment: -0.6,
  });
  expect(agentMood("paused", cheerful)).toMatchObject({
    expression: "neutral",
    sentiment: 0,
  });
  expect(agentMood("thinking", cheerful)).toBe(cheerful);
});
