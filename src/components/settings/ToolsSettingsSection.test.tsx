// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToolsSettingsSection } from "./ToolsSettingsSection";
import type * as agentService from "../../services/agent";

const state = vi.hoisted(() => ({ agent: {} as Record<string, unknown> }));
vi.mock("../../context/AgentContext", () => ({ useAgent: () => state.agent }));
vi.mock("./AboutYouSettings", () => ({ AboutYouSettings: () => null }));
vi.mock("../../services/cli", () => ({
  getCliStatus: () => Promise.resolve({ supported: false, installed: false, path: null }),
}));
vi.mock("../../services/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof agentService>()),
  researchBriefDefault: () => Promise.resolve("Prefer primary sources."),
  setupComputerPermissions: vi.fn(),
  openExternalUrl: vi.fn(() => Promise.resolve()),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLDivElement;
const setResearchBrief = vi.fn();
const SIGNED_OUT: agentService.EngineRoomStatus = {
  status: "signed_out", serverUrl: "https://engineroom.sh", account: null, webSearch: false, detail: null,
};
const SIGNED_IN: agentService.EngineRoomStatus = {
  status: "ready", serverUrl: "https://engineroom.sh",
  account: { name: "Ada Lovelace", email: "ada@example.com" }, webSearch: true, detail: null,
};
const ENGINE_ROOM_MODELS = [
  { id: "er:deepseek-v4p1-flash", label: "DeepSeek V4.1 Flash", provider: "engineroom" as const },
  { id: "er:glm-5p3-fast", label: "GLM 5.3 Fast", provider: "engineroom" as const },
  { id: "er:kimi-k3-fast", label: "Kimi K3 Fast", provider: "engineroom" as const },
];

beforeEach(async () => {
  setResearchBrief.mockClear();
  state.agent = {
    status: null, statusLoading: false, statusError: null,
    refreshStatus: () => Promise.resolve(),
    computerAccess: true, setComputerAccess: vi.fn(),
    webAccess: true, setWebAccess: vi.fn(),
    models: [{ id: "gpt-6-luna", label: "GPT-6-Luna" }], modelsLoading: false,
    researchModel: "gpt-6-luna", setResearchModel: vi.fn(),
    researchBrief: null, setResearchBrief,
    engineRoomStatus: SIGNED_OUT, engineRoomLoading: false, engineRoomError: null, engineRoomBusy: false,
    refreshEngineRoomStatus: vi.fn(() => Promise.resolve()),
    engineRoomModels: [], fastEditorHandoff: true, fastEditorModel: "",
    companionModel: "", setCompanionModel: vi.fn(), canFollowAlong: false,
  };
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => { root.render(<ToolsSettingsSection />); });
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

const brief = () => container.querySelector<HTMLTextAreaElement>("#research-brief")!;
function type(text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(brief(), text);
    brief().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("keeps a typed brief when a shortcut closes settings before the field loses focus", () => {
  expect(brief().value).toBe("Prefer primary sources.");
  type("  Only official documentation.  ");
  expect(setResearchBrief).not.toHaveBeenCalled();
  act(() => root.unmount());
  expect(setResearchBrief).toHaveBeenCalledTimes(1);
  expect(setResearchBrief).toHaveBeenCalledWith("Only official documentation.");
  root = createRoot(container);
});

it("saves nothing on the way out after a reset or with nothing typed", () => {
  act(() => root.unmount());
  expect(setResearchBrief).not.toHaveBeenCalled();
  root = createRoot(container);
  act(() => root.render(<ToolsSettingsSection />));
  type("Draft to throw away.");
  const reset = [...container.querySelectorAll("button")].find((button) => button.textContent === "Reset to default")!;
  act(() => reset.click());
  expect(setResearchBrief).toHaveBeenLastCalledWith(null);
  act(() => root.unmount());
  expect(setResearchBrief).toHaveBeenCalledTimes(1);
  root = createRoot(container);
});

it("renders the Antigravity integration card and toggles it", async () => {
  const setAntigravityEnabled = vi.fn();
  state.agent = {
    ...state.agent,
    antigravityEnabled: true,
    setAntigravityEnabled,
    antigravityStatus: { status: "ready", detail: null, binaryPath: "/usr/local/bin/agy" },
    antigravityLoading: false,
    antigravityError: null,
    antigravitySigningIn: false,
    refreshAntigravityStatus: vi.fn(),
    signInAntigravity: vi.fn(),
  };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  expect(container.textContent).toContain("Antigravity");
  expect(container.textContent).toContain("Using your local Antigravity plan");
  const toggle = [...container.querySelectorAll<HTMLInputElement>("input[type='checkbox']")]
    .find((input) => input.getAttribute("aria-describedby") === "antigravity-description")!;
  expect(toggle.checked).toBe(true);
  act(() => toggle.click());
  expect(setAntigravityEnabled).toHaveBeenCalledWith(false);
});

it("offers on-demand Antigravity CLI installation when agy is not found", async () => {
  const installAntigravity = vi.fn();
  state.agent = {
    ...state.agent,
    antigravityEnabled: true,
    setAntigravityEnabled: vi.fn(),
    antigravityStatus: {
      status: "unavailable",
      detail: "Antigravity CLI (`agy`) was not found on this Mac.",
      binaryPath: null,
    },
    antigravityLoading: false,
    antigravityError: null,
    antigravityInstalling: false,
    antigravityInstallProgress: null,
    installAntigravity,
    refreshAntigravityStatus: vi.fn(),
  };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  const installButton = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Install Antigravity CLI",
  )!;
  expect(installButton).toBeTruthy();
  act(() => installButton.click());
  expect(installAntigravity).toHaveBeenCalledTimes(1);
});

it("lets the user paste an authorization code or callback URL to finish Antigravity sign-in", async () => {
  const completeAntigravitySignIn = vi.fn();
  const cancelAntigravitySignIn = vi.fn();
  state.agent = {
    ...state.agent,
    antigravityEnabled: true,
    setAntigravityEnabled: vi.fn(),
    antigravityStatus: {
      status: "signed_out",
      detail: "Sign in with Google to use Antigravity models.",
      binaryPath: "/usr/local/bin/agy",
    },
    antigravityLoading: false,
    antigravityError: null,
    antigravitySigningIn: false,
    antigravityAuthUrl: "https://accounts.google.com/o/oauth2/auth?client_id=test",
    signInAntigravity: vi.fn(),
    completeAntigravitySignIn,
    cancelAntigravitySignIn,
    refreshAntigravityStatus: vi.fn(),
  };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  const input = container.querySelector<HTMLInputElement>(
    'input[aria-label="Antigravity authorization code or callback URL"]',
  )!;
  expect(input).toBeTruthy();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "  4/0AeanS0-sample-code  ",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submitButton = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Finish sign-in",
  )!;
  expect(submitButton).toBeTruthy();
  act(() => submitButton.click());
  expect(completeAntigravitySignIn).toHaveBeenCalledWith("4/0AeanS0-sample-code");

  const cancelButton = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Cancel",
  )!;
  act(() => cancelButton.click());
  expect(cancelAntigravitySignIn).toHaveBeenCalledTimes(1);
});

const engineRoomCard = () =>
  [...container.querySelectorAll("h3")].find((heading) => heading.textContent === "Engine Room")!
    .closest(".rounded-\\[10px\\]")!;
/** A button by its visible words, leaving out an icon's title. */
const button = (scope: ParentNode, label: string) =>
  [...scope.querySelectorAll("button")].find((item) =>
    [...item.childNodes].filter((node) => node.nodeName !== "svg").map((node) => node.textContent).join("") === label);
function fill(scope: ParentNode, label: string, value: string) {
  const field = [...scope.querySelectorAll("label")].find((item) => item.textContent === label)!;
  const input = scope.querySelector<HTMLInputElement>(`#${CSS.escape(field.htmlFor)}`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submit(scope: ParentNode, label: string) {
  await act(async () => { button(scope, label)!.click(); });
}

it("checks Engine Room with the gateway when settings opens", () => {
  expect(state.agent.refreshEngineRoomStatus).toHaveBeenCalledWith(true);
  expect(engineRoomCard().textContent).toContain("Signed out");
  expect(engineRoomCard().textContent).toContain("Fireworks FAST models through your Engine Room gateway.");
});

it("keeps Engine Room and Antigravity models out of the researcher list", async () => {
  state.agent = {
    ...state.agent,
    models: [
      { id: "gpt-6-luna", label: "GPT-6-Luna" },
      { id: "agy:gemini", label: "Gemini" },
      ...ENGINE_ROOM_MODELS,
    ],
  };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  const options = [...container.querySelectorAll<HTMLOptionElement>("#research-model option")];
  expect(options.map((option) => option.value)).toEqual(["gpt-6-luna"]);
});

it("signs in to Engine Room with the address typed into Custom server, and clears the password", async () => {
  const signInEngineRoom = vi.fn(() => Promise.resolve(true));
  state.agent = { ...state.agent, signInEngineRoom };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  const card = engineRoomCard();
  fill(card, "Email", "  ada@example.com ");
  fill(card, "Password", "correct horse");
  act(() => button(card, "Custom server")!.click());
  const server = [...card.querySelectorAll("label")].find((item) => item.textContent === "Server")!;
  expect(card.querySelector<HTMLInputElement>(`#${CSS.escape(server.htmlFor)}`)!.value).toBe("https://engineroom.sh");
  fill(card, "Server", "https://gateway.example.com");
  await submit(card, "Sign in to Engine Room");
  expect(signInEngineRoom).toHaveBeenCalledWith("ada@example.com", "correct horse", "https://gateway.example.com");
  const password = [...card.querySelectorAll("label")].find((item) => item.textContent === "Password")!;
  expect(card.querySelector<HTMLInputElement>(`#${CSS.escape(password.htmlFor)}`)!.value).toBe("");
});

it("shows a refused Engine Room sign-in as an alert in the form", async () => {
  state.agent = { ...state.agent, engineRoomError: "Wrong email or password." };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  expect(engineRoomCard().querySelector("[role='alert']")!.textContent).toBe("Wrong email or password.");
});

it("creates an Engine Room account in two steps and can go back to the details", async () => {
  const startEngineRoomSignUp = vi.fn(() => Promise.resolve({ email: "ada@example.com", expiresInSeconds: 600 }));
  const verifyEngineRoomSignUp = vi.fn(() => Promise.resolve(true));
  state.agent = { ...state.agent, startEngineRoomSignUp, verifyEngineRoomSignUp };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  const card = engineRoomCard();
  act(() => button(card, "Create account")!.click());
  fill(card, "Name", "Ada Lovelace");
  fill(card, "Email", "ada@example.com");
  fill(card, "Password", "correct horse");
  fill(card, "Invite code (optional)", "  ENGINE  ");
  await submit(card, "Send verification code");
  expect(startEngineRoomSignUp).toHaveBeenCalledWith("Ada Lovelace", "ada@example.com", "correct horse", "ENGINE", null);
  expect(card.textContent).toContain("We sent a 6-digit code to ada@example.com. It works for 10 minutes.");

  const verify = button(card, "Verify and sign in")!;
  expect(verify.disabled).toBe(true);
  fill(card, "Verification code", "12a34-56789");
  expect(verify.disabled).toBe(false);
  await submit(card, "Verify and sign in");
  expect(verifyEngineRoomSignUp).toHaveBeenCalledWith("ada@example.com", "123456", null);

  act(() => button(card, "Back")!.click());
  expect(button(card, "Create account")!.getAttribute("aria-pressed")).toBe("true");
  const password = [...card.querySelectorAll("label")].find((item) => item.textContent === "Password")!;
  expect(card.querySelector<HTMLInputElement>(`#${CSS.escape(password.htmlFor)}`)!.value).toBe("");
});

it("shows the signed-in Engine Room account with fast editor handoff and its model", async () => {
  const setFastEditorHandoff = vi.fn();
  const setFastEditorModel = vi.fn();
  state.agent = {
    ...state.agent,
    engineRoomStatus: SIGNED_IN,
    engineRoomModels: ENGINE_ROOM_MODELS,
    fastEditorModel: "er:glm-5p3-fast",
    setFastEditorHandoff,
    setFastEditorModel,
  };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  const card = engineRoomCard();
  expect(card.textContent).toContain("Ready");
  expect(card.textContent).toContain("Ada Lovelace · ada@example.com");
  expect(card.textContent).toContain("engineroom.sh · Web search on");
  expect(card.querySelector("form")).toBeNull();

  const handoff = card.querySelector<HTMLInputElement>("input[aria-describedby='fast-editor-description']")!;
  expect(handoff.checked).toBe(true);
  const select = card.querySelector<HTMLSelectElement>("#fast-editor-model")!;
  expect([...select.options].map((option) => option.textContent)).toEqual(["DeepSeek V4.1 Flash", "GLM 5.3 Fast", "Kimi K3 Fast"]);
  expect(select.value).toBe("er:glm-5p3-fast");
  act(() => {
    select.value = "er:kimi-k3-fast";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(setFastEditorModel).toHaveBeenCalledWith("er:kimi-k3-fast");
  act(() => handoff.click());
  expect(setFastEditorHandoff).toHaveBeenCalledWith(false);

  state.agent = { ...state.agent, fastEditorHandoff: false };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  expect(engineRoomCard().querySelector("#fast-editor-model")).toBeNull();
});

it("refreshes and signs out of Engine Room from the card", async () => {
  const signOutEngineRoom = vi.fn(() => Promise.resolve());
  state.agent = { ...state.agent, engineRoomStatus: SIGNED_IN, signOutEngineRoom };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  vi.mocked(state.agent.refreshEngineRoomStatus as () => Promise<void>).mockClear();
  const card = engineRoomCard();
  act(() => button(card, "Refresh")!.click());
  expect(state.agent.refreshEngineRoomStatus).toHaveBeenCalledWith(true);
  await submit(card, "Sign out");
  expect(signOutEngineRoom).toHaveBeenCalledTimes(1);
});

it("lets the writer pick a Fireworks Fast model for follow-along check-ins", async () => {
  const setCompanionModel = vi.fn();
  state.agent = {
    ...state.agent,
    engineRoomStatus: SIGNED_IN,
    engineRoomModels: ENGINE_ROOM_MODELS,
    models: [{ id: "gpt-6-luna", label: "GPT-6-Luna" }, ...ENGINE_ROOM_MODELS],
    companionModel: "",
    setCompanionModel,
  };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  const select = container.querySelector<HTMLSelectElement>("#follow-along-model")!;
  expect(select.value).toBe("");
  expect([...select.options].map((option) => option.textContent)).toEqual([
    "Same as chat model",
    "DeepSeek V4.1 Flash",
    "GLM 5.3 Fast",
    "Kimi K3 Fast",
    "GPT-6-Luna",
  ]);
  act(() => {
    select.value = "er:deepseek-v4p1-flash";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(setCompanionModel).toHaveBeenCalledWith("er:deepseek-v4p1-flash");
});

it("exposes global harness permission modes and warns on full access", async () => {
  const setPermissionMode = vi.fn();
  state.agent = {
    ...state.agent,
    permissionMode: "ask",
    setPermissionMode,
  };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  const select = container.querySelector<HTMLSelectElement>("#harness-permission-mode")!;
  expect(select.value).toBe("ask");
  expect([...select.options].map((option) => option.value)).toEqual([
    "read_only",
    "ask",
    "auto",
    "full_access",
  ]);
  expect(container.textContent).toContain("Workspace sandbox, approval on request");
  expect(container.textContent).not.toContain("Commands run without sandboxing or confirmation prompts.");

  act(() => {
    select.value = "auto";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(setPermissionMode).toHaveBeenCalledWith("auto");

  state.agent = { ...state.agent, permissionMode: "full_access", setPermissionMode };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  expect(container.textContent).toContain("Commands run without sandboxing or confirmation prompts.");
});

const readingLensCard = () =>
  [...container.querySelectorAll("h3")].find((heading) => heading.textContent === "Reading lens")!
    .closest(".rounded-\\[10px\\]")!;

it("shows the reading lens block across not installed, downloading, installed, and failed model states", async () => {
  const installLensModel = vi.fn();
  const removeLensModel = vi.fn();
  const setLensLabeller = vi.fn();

  // Not installed: shows download size, Install button, and disables local mode.
  state.agent = {
    ...state.agent,
    lensLabeller: "assisted",
    setLensLabeller,
    lensModelStatus: { installed: false, version: "1", source: "none", archiveBytes: 61_477_375 },
    lensModelLoading: false,
    lensModelInstalling: false,
    lensModelRemoving: false,
    lensModelProgress: null,
    lensModelError: null,
    installLensModel,
    removeLensModel,
    refreshLensModelStatus: vi.fn(),
  };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  let card = readingLensCard();
  expect(card.textContent).toContain("Not installed");
  expect(card.textContent).toContain("61 MB download");
  const localRadio = card.querySelector<HTMLInputElement>('input[name="lens-labeller"][value="local"]')!;
  const assistedRadio = card.querySelector<HTMLInputElement>('input[name="lens-labeller"][value="assisted"]')!;
  expect(assistedRadio.checked).toBe(true);
  expect(localRadio.disabled).toBe(true);
  act(() => button(card, "Install")!.click());
  expect(installLensModel).toHaveBeenCalledTimes(1);

  // Downloading with progress: shows detail and progress bar.
  state.agent = {
    ...state.agent,
    lensModelInstalling: true,
    lensModelProgress: { stage: "downloading", detail: "Downloading reading lens model (45%)…", percent: 45 },
  };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  card = readingLensCard();
  expect(card.textContent).toContain("Downloading…");
  expect(card.textContent).toContain("Downloading reading lens model (45%)…");
  expect(card.querySelector('[role="status"]')).not.toBeNull();

  // Installed: shows Remove, enables local mode, and updates labeller choice.
  state.agent = {
    ...state.agent,
    lensModelInstalling: false,
    lensModelProgress: null,
    lensModelStatus: { installed: true, version: "1", source: "installed", archiveBytes: 61_477_375 },
  };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  card = readingLensCard();
  expect(card.textContent).toContain("Installed");
  const enabledLocalRadio = card.querySelector<HTMLInputElement>('input[name="lens-labeller"][value="local"]')!;
  expect(enabledLocalRadio.disabled).toBe(false);
  act(() => enabledLocalRadio.click());
  expect(setLensLabeller).toHaveBeenCalledWith("local");
  act(() => button(card, "Remove")!.click());
  expect(removeLensModel).toHaveBeenCalledTimes(1);

  // Failed: shows error alert and Retry button.
  state.agent = {
    ...state.agent,
    lensModelStatus: { installed: false, version: "1", source: "none", archiveBytes: 61_477_375 },
    lensModelError: "The reading lens model download isn't available yet (404).",
  };
  await act(async () => { root.render(<ToolsSettingsSection />); });
  card = readingLensCard();
  expect(card.textContent).toContain("Failed");
  expect(card.querySelector('[role="alert"]')?.textContent).toBe(
    "The reading lens model download isn't available yet (404).",
  );
  act(() => button(card, "Retry")!.click());
  expect(installLensModel).toHaveBeenCalledTimes(2);
});
