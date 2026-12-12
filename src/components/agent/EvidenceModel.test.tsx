// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EvidenceModel } from "./EvidenceModel";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../services/agent", () => ({ errorMessage: String }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const missing = { installed: false, bytes: 878832551, progress: null };
let root: Root;
let host: HTMLDivElement;
const button = () => host.querySelector("button")!;
const click = () => act(async () => { button().click(); });

beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset();
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it("recovers from an unreadable status and a failed download without installing on its own", async () => {
  invoke.mockResolvedValueOnce({}).mockImplementation(async name => {
    if (name === "evidence_model_install") throw new Error("Offline");
    return missing;
  });
  await act(async () => root.render(<EvidenceModel />));
  expect(button().textContent).toBe("Retry");
  await click();
  expect(host.textContent).toContain("879 MB");
  expect(invoke.mock.calls.every(([command]) => command === "evidence_model_status")).toBe(true);
  await click();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Offline");
  expect(button().textContent).toBe("Install model");
  expect(button().disabled).toBe(false);
});

it("polls only during download and keeps the Ideas form in sync with Settings", async () => {
  let status: { installed: boolean; bytes: number; progress: number | null } = missing;
  let finish!: () => void;
  invoke.mockImplementation(async command => {
    if (command === "evidence_model_install") {
      status = { ...missing, progress: 15 };
      return new Promise<void>(resolve => { finish = resolve; });
    }
    if (command === "evidence_model_remove") status = missing;
    return status;
  });
  await act(async () => root.render(<><EvidenceModel /><EvidenceModel>Private form</EvidenceModel></>));
  expect(host.textContent).not.toContain("Private form");
  await click();
  expect(host.textContent).toContain("Downloading 15%");
  expect(button().disabled).toBe(true);
  status = { ...missing, progress: 83 };
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  expect(host.textContent).toContain("Downloading 83%");
  status = { ...missing, installed: true };
  await act(async () => finish());
  expect(host.textContent).toContain("Private form");
  expect(button().textContent).toBe("Remove model");
  const calls = invoke.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(2400); });
  expect(invoke).toHaveBeenCalledTimes(calls);
  await click();
  expect(host.textContent).not.toContain("Private form");
  expect(button().textContent).toBe("Install model");
});
