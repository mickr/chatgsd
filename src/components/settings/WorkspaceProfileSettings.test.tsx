// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceProfile } from "../../lib/agent/workspaceProfile";
import { WorkspaceProfileSettings } from "./WorkspaceProfileSettings";

const invoke = vi.hoisted(() => vi.fn());
const account = vi.hoisted(() => ({ email: "" }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../context/AgentContext", () => ({ useAgent: () => ({ status: { account } }) }));
vi.mock("../../services/agent", () => ({ errorMessage: String }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const isolated: WorkspaceProfile = {
  token: "scope", identity: "writer", isolated: true,
  projects: false, skills: false, mcp: false, computer: false, research: false,
};
const shared: WorkspaceProfile = {
  ...isolated, isolated: false,
  projects: true, skills: true, mcp: true, computer: true, research: true,
};
let root: Root;
let container: HTMLDivElement;
const render = async (folder = "/notes") => {
  await act(async () => { root.render(<WorkspaceProfileSettings folder={folder} />); });
};
const inputs = () => Array.from(container.querySelectorAll("input"));
const click = async (input: HTMLElement) => { await act(async () => { input.click(); }); };

beforeEach(() => {
  account.email = "writer@example.org";
  invoke.mockReset();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("starts isolation with no shared resources and restores global defaults on exit", async () => {
  invoke.mockResolvedValueOnce(shared).mockResolvedValueOnce(isolated).mockResolvedValueOnce(shared);
  await render();
  expect(invoke).toHaveBeenCalledWith("agent_workspace_profile", { folder: "/notes" });
  expect(inputs().slice(1).every(input => input.checked && input.disabled)).toBe(true);
  await click(inputs()[0]);
  expect(invoke).toHaveBeenLastCalledWith("agent_set_workspace_profile", { folder: "/notes", profile: isolated });
  expect(inputs()).toHaveLength(6);
  expect(inputs().slice(1).every(input => !input.checked && !input.disabled)).toBe(true);
  await click(inputs()[0]);
  expect(invoke).toHaveBeenLastCalledWith("agent_set_workspace_profile", { folder: "/notes", profile: shared });
  expect(inputs()[0].checked).toBe(false);
});

it("shares only selected resources and uses the returned token for subsequent edits", async () => {
  const saved = { ...isolated, token: "new", mcp: true };
  invoke.mockResolvedValueOnce(isolated).mockResolvedValueOnce(saved).mockResolvedValueOnce({ ...saved, skills: true });
  await render();
  await click(container.querySelector('[aria-label="MCP servers"]')!);
  expect(invoke).toHaveBeenLastCalledWith("agent_set_workspace_profile", {
    folder: "/notes", profile: { ...isolated, mcp: true },
  });
  await click(container.querySelector('[aria-label="Global skills"]')!);
  expect(invoke).toHaveBeenLastCalledWith("agent_set_workspace_profile", {
    folder: "/notes", profile: { ...saved, skills: true },
  });
});

it("allows a reload after a failed read and keeps the saved grants after a rejected change", async () => {
  invoke.mockRejectedValueOnce("offline").mockResolvedValueOnce(isolated).mockRejectedValueOnce("stale");
  await render();
  expect(inputs()).toHaveLength(0);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("offline");
  await click(container.querySelector("button")!);
  await click(inputs()[0]);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("stale");
  expect(inputs()[0].checked).toBe(true);
});

it("discards a late read after changing folders and reloads on account switch", async () => {
  let finish!: (profile: WorkspaceProfile) => void;
  invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(isolated).mockResolvedValueOnce(shared);
  await render();
  await render("/other");
  await act(async () => { finish(shared); });
  expect(inputs()[0].checked).toBe(true);
  account.email = "other@example.org";
  await render("/other");
  expect(inputs()[0].checked).toBe(false);
  expect(invoke).toHaveBeenCalledTimes(3);
});
