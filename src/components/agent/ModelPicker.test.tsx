// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "../ui";
import { ModelPicker, type ModelPickerProps } from "./ModelPicker";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const MODELS = [
  { id: "gpt-x", label: "GPT X" },
  { id: "agy:gemini-3", label: "Gemini 3", provider: "antigravity" as const },
  { id: "er:deepseek-v4p1-flash", label: "DeepSeek V4.1 Flash", provider: "engineroom" as const },
  { id: "er:kimi-k3-fast", label: "Kimi K3 Fast", provider: "engineroom" as const },
];
let root: Root;
let container: HTMLDivElement;
const onSelectModel = vi.fn();
const onToggleFastEditor = vi.fn();

function render(props: Partial<ModelPickerProps> = {}) {
  act(() =>
    root.render(
      <TooltipProvider>
        <ModelPicker
          ready
          disabled={false}
          modelsLoading={false}
          model="gpt-x"
          models={MODELS}
          onSelectModel={onSelectModel}
          effort=""
          efforts={[]}
          priorityMode={false}
          supportsPriority={false}
          priorityDescription={null}
          fastEditor={{ enabled: true, label: "DeepSeek V4.1 Flash" }}
          onToggleFastEditor={onToggleFastEditor}
          {...props}
        />
      </TooltipProvider>,
    ),
  );
}
const trigger = () => container.querySelector<HTMLButtonElement>('[aria-label="Agent model"]')!;
const openPopover = () => act(() => trigger().click());
/** What a control says, leaving out an icon's title. */
const words = (element: Element) =>
  [...element.childNodes].filter((node) => node.nodeName !== "svg").map((node) => node.textContent).join("");
const tabs = () => [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
const tab = (name: string) => tabs().find((item) => words(item) === name)!;
const options = () => [...document.querySelectorAll('[role="option"]')].map((item) => item.textContent);
const fastEditorSwitch = () =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find((item) => item.textContent?.includes("Fast editor"));

beforeEach(() => {
  onSelectModel.mockClear();
  onToggleFastEditor.mockClear();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

it("puts each engine with models on its own tab and selects an Engine Room model from the Fast tab", () => {
  render({ model: "agy:gemini-3" });
  expect(trigger().querySelector("[data-provider]")!.getAttribute("data-provider")).toBe("antigravity");
  openPopover();
  expect(tabs().map(words)).toEqual(["ChatGPT", "Antigravity", "Fast"]);
  expect(tab("Antigravity").getAttribute("aria-selected")).toBe("true");
  expect(options()).toEqual(["Gemini 3"]);

  act(() => tab("Fast").click());
  expect(tab("Fast").getAttribute("aria-selected")).toBe("true");
  expect(options()).toEqual(["DeepSeek V4.1 Flash", "Kimi K3 Fast"]);
  act(() => [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')][1].click());
  expect(onSelectModel).toHaveBeenCalledWith("er:kimi-k3-fast");
});

it("shows no tabs when only one engine has models", () => {
  render({ models: MODELS.slice(2), model: "er:deepseek-v4p1-flash" });
  openPopover();
  expect(tabs()).toHaveLength(0);
  expect(options()).toEqual(["DeepSeek V4.1 Flash", "Kimi K3 Fast"]);
});

it("lets a ChatGPT planner switch its fast editor and marks the trigger while it is on", () => {
  render();
  expect(trigger().textContent).toContain("Fast edits");
  openPopover();
  const toggle = fastEditorSwitch()!;
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(toggle.textContent).toContain("Plans here, edits on DeepSeek V4.1 Flash");
  act(() => toggle.click());
  expect(onToggleFastEditor).toHaveBeenCalledWith(false);

  render({ fastEditor: { enabled: false, label: "DeepSeek V4.1 Flash" } });
  expect(trigger().textContent).not.toContain("Fast edits");
  expect(fastEditorSwitch()!.getAttribute("aria-checked")).toBe("false");
  act(() => fastEditorSwitch()!.click());
  expect(onToggleFastEditor).toHaveBeenCalledWith(true);
});

it("offers the fast editor to an Antigravity planner too", () => {
  render({ model: "agy:gemini-3" });
  openPopover();
  expect(fastEditorSwitch()).toBeDefined();
});

it("shows the quick reply model and keeps the selected planner when toggled", () => {
  const onToggleQuickReplies = vi.fn();
  const model = "agy:gemini-3";
  const quickReplies = { label: "Gemini 4 Hydrogen", enabled: false };
  render({ model, quickReplies, onToggleQuickReplies });
  openPopover();
  const toggle = () => [...document.querySelectorAll<HTMLButtonElement>('[role="switch"]')]
    .find(button => button.textContent?.includes("Quick replies"));
  expect(toggle()?.textContent).toContain("Gemini 4 Hydrogen on Low");
  expect(toggle()?.getAttribute("aria-checked")).toBe("false");
  act(() => toggle()!.click());
  expect(onToggleQuickReplies).toHaveBeenCalledWith(true);
  expect(onSelectModel).not.toHaveBeenCalled();
  render({ model, quickReplies: { ...quickReplies, enabled: true }, onToggleQuickReplies });
  expect(trigger().textContent).toContain("Quick replies");
  expect(toggle()?.getAttribute("aria-checked")).toBe("true");
  act(() => tab("ChatGPT").click());
  expect(toggle()).toBeUndefined();
});

it("hides the fast editor on an Engine Room model, which makes its own edits, and without Engine Room", () => {
  render({ model: "er:deepseek-v4p1-flash" });
  expect(trigger().querySelector("[data-provider]")!.getAttribute("data-provider")).toBe("engineroom");
  expect(trigger().textContent).not.toContain("Fast edits");
  openPopover();
  expect(tab("Fast").getAttribute("aria-selected")).toBe("true");
  expect(fastEditorSwitch()).toBeUndefined();

  render({ model: "gpt-x", fastEditor: null });
  expect(fastEditorSwitch()).toBeUndefined();
  expect(trigger().textContent).not.toContain("Fast edits");
});
