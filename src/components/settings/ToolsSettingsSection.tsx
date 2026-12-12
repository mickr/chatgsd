import { useEffect, useReducer, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { toast } from "sonner";
import { Button, Select } from "../ui";
import { AntigravityIcon, SpinnerIcon, ChatGPTIcon, EngineRoomIcon } from "../icons";
import { useAgent } from "../../context/AgentContext";
import { AboutYouSettings } from "./AboutYouSettings";
import { AntigravitySignIn } from "../agent/AntigravitySignIn";
import { EngineRoomSignIn } from "../agent/EngineRoomSignIn";
import { ContinueWithChatGPT, ManageUsage, PlanNotice } from "../agent/ChatGPTAccount";
import { ComputerPermissions } from "../agent/ComputerPermissions";
import { EvidenceModel } from "../agent/EvidenceModel";
import { mod } from "../../lib/platform";
import * as cliService from "../../services/cli";
import type { CliStatus } from "../../services/cli";
import {
  DEFAULT_LENS_LABELLER,
  DEFAULT_PERMISSION_MODE,
  PERMISSION_MODES,
  errorMessage,
  modelProvider,
  parsePermissionMode,
  permissionModeInfo,
  researchBriefDefault,
  type LensLabeller,
  type PermissionMode,
} from "../../services/agent";

type CliState = {
  status: CliStatus | null;
  loaded: boolean;
  error: boolean;
  operating: boolean;
};

type CliAction =
  | { type: "loaded"; status: CliStatus }
  | { type: "error" }
  | { type: "operating" }
  | { type: "operated"; status: CliStatus }
  | { type: "operate_failed" };

const cliInitialState: CliState = {
  status: null,
  loaded: false,
  error: false,
  operating: false,
};

function cliReducer(state: CliState, action: CliAction): CliState {
  switch (action.type) {
    case "loaded":
      return { ...state, status: action.status, loaded: true, error: false };
    case "error":
      return { ...state, error: true };
    case "operating":
      return { ...state, operating: true };
    case "operated":
      return { ...state, status: action.status, operating: false };
    case "operate_failed":
      return { ...state, operating: false };
  }
}

function CliUsageHint() {
  return (
    <p className="text-sm text-text-muted font-mono">
      scratch file.md # open note
      <br />
      scratch . # open folder
      <br />
      scratch # launch app
    </p>
  );
}

const STATUS_LABELS = { ready: "Ready", signed_out: "Signed out", error: "Codex unavailable" };
const ANTIGRAVITY_STATUS_LABELS = {
  ready: "Ready",
  signed_out: "Sign in required",
  unavailable: "CLI not found",
  error: "Unavailable",
} as const;

function AntigravityIntegrationCard() {
  const agent = useAgent();
  const enabled = !!agent.antigravityEnabled;
  const agyStatus = agent.antigravityStatus ?? null;
  const loading = !!agent.antigravityLoading;
  const error = agent.antigravityError ?? null;
  const installing = !!agent.antigravityInstalling;
  const installProgress = agent.antigravityInstallProgress ?? null;
  const authPending = !!agent.antigravityAuthUrl;
  const statusLabel = !enabled
    ? "Off"
    : installing
      ? "Installing…"
      : authPending
        ? "Finish sign-in"
        : loading
          ? "Checking…"
          : agyStatus
            ? ANTIGRAVITY_STATUS_LABELS[agyStatus.status]
            : "Enabled";
  return (
    <div className="mt-3 rounded-[10px] border border-border p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <AntigravityIcon className="w-4.5 h-4.5" />
          <h3 className="text-sm font-medium">Antigravity</h3>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-xs text-text-muted">{statusLabel}</span>
          <input
            type="checkbox"
            aria-label="Enable Antigravity"
            checked={enabled}
            disabled={installing}
            onChange={(event) => agent.setAntigravityEnabled?.(event.target.checked)}
            aria-describedby="antigravity-description"
          />
        </div>
      </div>
      <p id="antigravity-description" className="text-xs text-text-muted leading-relaxed">
        Antigravity powers Google Gemini and other models using your local{" "}
        <code className="font-mono text-[11px] bg-bg-muted px-1 py-0.5 rounded">agy</code> CLI and Antigravity plan.
        Models appear alongside ChatGPT in the agent panel.
      </p>
      {enabled && installing && (
        <div className="space-y-2" role="status" aria-live="polite">
          <div className="flex items-center gap-2 text-xs text-text-muted">
            <SpinnerIcon className="w-3.5 h-3.5 animate-spin shrink-0" />
            <span>{installProgress?.detail ?? "Installing Antigravity CLI…"}</span>
          </div>
          {typeof installProgress?.percent === "number" && (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-muted">
              <div
                className="h-full bg-accent transition-[width] duration-150"
                style={{ width: `${Math.min(100, Math.max(0, installProgress.percent))}%` }}
              />
            </div>
          )}
        </div>
      )}
      {enabled && !installing && loading && (
        <div className="flex items-center gap-2 text-xs text-text-muted">
          <SpinnerIcon className="w-3.5 h-3.5 animate-spin" />
          Checking your Antigravity session…
        </div>
      )}
      {enabled && error && (
        <p role="alert" className="text-xs text-red-500">
          {error}
        </p>
      )}
      {enabled && !installing && !loading && agyStatus?.status === "ready" && (
        <div className="text-xs space-y-1">
          <p className="text-text-muted">Using your local Antigravity plan</p>
        </div>
      )}
      {enabled && !installing && !loading && !authPending && agyStatus?.detail && (
        <p className="text-xs text-text-muted">{agyStatus.detail}</p>
      )}
      {enabled && !installing && !loading && agyStatus?.status === "unavailable" && (
        <div className="flex items-center gap-3">
          <Button
            variant="outline"
            size="sm"
            onClick={() => { void agent.installAntigravity?.(); }}
          >
            Install Antigravity CLI
          </Button>
          <button
            type="button"
            className="text-xs text-text-muted hover:text-text"
            onClick={() => { void agent.refreshAntigravityStatus?.(); }}
          >
            Check again
          </button>
        </div>
      )}
      {enabled && !installing && !loading && (agyStatus?.status === "signed_out" || authPending) && (
        <AntigravitySignIn />
      )}
      {enabled && !installing && !loading && (agyStatus?.status === "ready" || agyStatus?.status === "error" || (error && agyStatus?.status !== "unavailable")) && (
        <div className="flex items-center justify-between text-xs">
          <button
            type="button"
            className="text-text-muted hover:text-text"
            onClick={() => { void agent.refreshAntigravityStatus?.(); }}
          >
            {agyStatus?.status === "ready" ? "Refresh" : "Try again"}
          </button>
        </div>
      )}
    </div>
  );
}

const ENGINE_ROOM_STATUS_LABELS = { ready: "Ready", signed_out: "Signed out", error: "Unavailable" } as const;

function EngineRoomIntegrationCard() {
  const agent = useAgent();
  const status = agent.engineRoomStatus;
  const ready = status?.status === "ready";
  const statusLabel = agent.engineRoomLoading
    ? "Checking…"
    : status
      ? ENGINE_ROOM_STATUS_LABELS[status.status]
      : agent.engineRoomError ? ENGINE_ROOM_STATUS_LABELS.error : "Checking…";
  return (
    <div className="mt-3 rounded-[10px] border border-border p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <EngineRoomIcon className="w-4.5 h-4.5" />
          <h3 className="text-sm font-medium">Engine Room</h3>
        </div>
        <span className="text-xs text-text-muted">{statusLabel}</span>
      </div>
      <p className="text-xs text-text-muted leading-relaxed">
        Fireworks FAST models through your Engine Room gateway. Use them directly for instant edits, or let ChatGPT
        and Antigravity plan and hand off edits to fast workers.
      </p>
      {status?.detail && <p className="text-xs text-text-muted">{status.detail}</p>}
      {status?.status === "signed_out" && <EngineRoomSignIn />}
      {!ready && status?.status !== "signed_out" && agent.engineRoomError && (
        <p role="alert" className="text-xs text-red-500">{agent.engineRoomError}</p>
      )}
      {ready && status.account && (
        <>
          <div className="text-xs space-y-1">
            <p>
              {status.account.name}
              <span className="text-text-muted"> · {status.account.email}</span>
            </p>
            <p className="text-text-muted">
              {status.serverUrl.replace(/^https:\/\//, "")} · Web search {status.webSearch ? "on" : "off"}
            </p>
          </div>
          {agent.engineRoomError && <p role="alert" className="text-xs text-red-500">{agent.engineRoomError}</p>}
          <FastEditorSettings />
        </>
      )}
      {(status ? status.status !== "signed_out" : !!agent.engineRoomError) && (
        <div className="flex items-center justify-between text-xs">
          <button
            type="button"
            className="text-text-muted hover:text-text"
            disabled={agent.engineRoomLoading || agent.engineRoomBusy}
            onClick={() => { void agent.refreshEngineRoomStatus(true); }}
          >
            {ready ? "Refresh" : "Try again"}
          </button>
          {ready && (
            <button
              type="button"
              className="text-text-muted hover:text-text"
              disabled={agent.engineRoomBusy}
              onClick={() => { void agent.signOutEngineRoom(); }}
            >
              {agent.engineRoomBusy ? "Signing out…" : "Sign out"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function FastEditorSettings() {
  const agent = useAgent();
  return (
    <div className="pt-3 border-t border-border border-dashed space-y-3">
      <label className="flex items-center justify-between gap-4 text-sm font-medium">
        Fast editor handoff
        <input
          type="checkbox"
          checked={agent.fastEditorHandoff}
          onChange={(event) => agent.setFastEditorHandoff(event.target.checked)}
          aria-describedby="fast-editor-description"
        />
      </label>
      <p id="fast-editor-description" className="text-xs text-text-muted leading-relaxed">
        ChatGPT and Antigravity plan edits in detail and hand all open-note editing to Fireworks Fast models.
        Turn off to let the selected model edit directly.
      </p>
      {agent.fastEditorHandoff && (
        <div className="space-y-1.5">
          <label htmlFor="fast-editor-model" className="block text-xs font-medium">Fast editor model</label>
          <Select
            id="fast-editor-model"
            value={agent.fastEditorModel}
            disabled={!agent.engineRoomModels.length}
            onChange={(event) => agent.setFastEditorModel(event.target.value)}
          >
            {agent.engineRoomModels.length ? (
              agent.engineRoomModels.map((model) => (
                <option key={model.id} value={model.id}>{model.label}</option>
              ))
            ) : (
              <option value="">{agent.modelsLoading ? "Loading models…" : "No models available"}</option>
            )}
          </Select>
        </div>
      )}
    </div>
  );
}

/** Global default permission mode for Codex and Antigravity; chats can override it in the agent panel. */
function HarnessPermissionsSettings() {
  const agent = useAgent();
  const mode: PermissionMode = agent.permissionMode ?? DEFAULT_PERMISSION_MODE;
  const info = permissionModeInfo(mode);
  return (
    <div className="mt-4 rounded-[10px] border border-border p-4 space-y-3">
      <div className="space-y-1.5">
        <label htmlFor="harness-permission-mode" className="block text-sm font-medium">
          Harness permissions
        </label>
        <p id="harness-permission-description" className="text-xs text-text-muted leading-relaxed">
          Default execution mode for Codex and Antigravity. You can override this for any conversation in the agent
          panel. Tracked note edits always go through ChatGSD&apos;s editor.
        </p>
        <Select
          id="harness-permission-mode"
          aria-describedby="harness-permission-description"
          value={mode}
          onChange={(event) => agent.setPermissionMode?.(parsePermissionMode(event.target.value))}
        >
          {PERMISSION_MODES.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </Select>
      </div>
      <div className="text-xs text-text-muted space-y-1 leading-relaxed">
        <p>{info.description}</p>
        <p>
          <span className="font-medium text-text">Codex:</span> {info.codexSummary}
          {" · "}
          <span className="font-medium text-text">Antigravity:</span> {info.antigravitySummary}
        </p>
        {mode === "full_access" && (
          <p className="text-amber-600 dark:text-amber-400">
            Commands run without sandboxing or confirmation prompts. Background check-ins still stay read-only.
          </p>
        )}
      </div>
    </div>
  );
}

/** Model for background follow-along check-ins, writing suggestions, and starters. */
function FollowAlongSettings() {
  const agent = useAgent();
  const fastModels = agent.engineRoomModels;
  const chatGptModels = agent.models.filter((model) => modelProvider(model.id) === "chatgpt");
  const antigravityModels = agent.models.filter((model) => modelProvider(model.id) === "antigravity");
  const hasAny = fastModels.length > 0 || chatGptModels.length > 0 || antigravityModels.length > 0;
  return (
    <div className="mt-4 rounded-[10px] border border-border p-4 space-y-3">
      <div className="space-y-1.5">
        <label htmlFor="follow-along-model" className="block text-sm font-medium">
          Follow-along model
        </label>
        <p id="follow-along-description" className="text-xs text-text-muted leading-relaxed">
          Powers background check-ins, writing suggestions, and starters as you write.
          Pick an Engine Room Fast model for quick follow-along while keeping ChatGPT or Antigravity for editing.
        </p>
        <Select
          id="follow-along-model"
          aria-describedby="follow-along-description"
          value={agent.companionModel}
          disabled={!hasAny}
          onChange={(event) => agent.setCompanionModel(event.target.value)}
        >
          <option value="">Same as chat model</option>
          {fastModels.length > 0 && (
            <optgroup label="Engine Room (Fast)">
              {fastModels.map((model) => (
                <option key={model.id} value={model.id}>{model.label}</option>
              ))}
            </optgroup>
          )}
          {chatGptModels.length > 0 && (
            <optgroup label="ChatGPT">
              {chatGptModels.map((model) => (
                <option key={model.id} value={model.id}>{model.label}</option>
              ))}
            </optgroup>
          )}
          {antigravityModels.length > 0 && (
            <optgroup label="Antigravity">
              {antigravityModels.map((model) => (
                <option key={model.id} value={model.id}>{model.label}</option>
              ))}
            </optgroup>
          )}
        </Select>
      </div>
    </div>
  );
}

/** Internet access and the researcher role that does the web work. */
function InternetAccessSettings() {
  const agent = useAgent();
  // The researcher is a Codex role, so it runs on ChatGPT models only.
  const researchModels = agent.models.filter((model) => modelProvider(model.id) === "chatgpt");
  const [defaultBrief, setDefaultBrief] = useState("");
  // What's being typed; null while the field shows the saved brief.
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    researchBriefDefault().then(
      (brief) => { if (active) setDefaultBrief(brief); },
      (error) => toast.error(`Couldn't load the researcher's brief: ${errorMessage(error)}`),
    );
    return () => { active = false; };
  }, []);
  const commit = (text: string) => {
    const next = text.trim();
    agent.setResearchBrief(next && next !== defaultBrief ? next : null);
  };
  const saveDraft = () => {
    if (draft === null) return;
    commit(draft);
    setDraft(null);
  };
  // A tab shortcut or closing settings removes the field without blurring it,
  // so what was typed is saved on the way out too.
  const unsaved = useRef<(() => void) | null>(null);
  unsaved.current = draft === null ? null : () => commit(draft);
  useEffect(() => () => unsaved.current?.(), []);
  return (
    <div className="mt-4 rounded-[10px] border border-border p-4 space-y-3">
      <label className="flex items-center justify-between gap-4 text-sm font-medium">
        Internet access
        <input
          type="checkbox"
          checked={agent.webAccess}
          onChange={(event) => agent.setWebAccess(event.target.checked)}
          aria-describedby="web-access-description"
        />
      </label>
      <p id="web-access-description" className="text-xs text-text-muted leading-relaxed">
        When a request needs information your notes don't have, the agent hands a question to a researcher
        that searches the web, reads pages and reports back with its sources. Searches run through ChatGPT,
        and pages it reads in full are fetched from this Mac. The researcher gets the question, not your notes.
        If a site it reads publishes a skill that fits your work, the agent offers it for you to save.
      </p>
      {agent.webAccess && (
        <div className="pt-3 border-t border-border border-dashed space-y-3">
          <div>
            <h3 className="text-sm font-medium">Researcher</h3>
            <p className="text-xs text-text-muted leading-relaxed">
              A separate agent role with its own model and brief. Lighter models keep research quick.
            </p>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="research-model" className="block text-xs font-medium">Model</label>
            <Select
              id="research-model"
              value={agent.researchModel}
              disabled={!researchModels.length}
              onChange={(event) => agent.setResearchModel(event.target.value)}
            >
              {researchModels.length ? (
                researchModels.map((model) => (
                  <option key={model.id} value={model.id}>{model.label}</option>
                ))
              ) : (
                <option value="">
                  {agent.modelsLoading ? "Loading models…" : "Available after signing in"}
                </option>
              )}
            </Select>
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="research-brief" className="font-medium">Brief</label>
              {(agent.researchBrief !== null || draft !== null) && (
                <button
                  type="button"
                  className="text-text-muted hover:text-text"
                  onClick={() => { setDraft(null); agent.setResearchBrief(null); }}
                >
                  Reset to default
                </button>
              )}
            </div>
            <textarea
              id="research-brief"
              rows={5}
              maxLength={4000}
              value={draft ?? agent.researchBrief ?? defaultBrief}
              onChange={(event) => setDraft(event.target.value)}
              onBlur={saveDraft}
              aria-describedby="research-brief-description"
              className="block w-full resize-y rounded-md border border-border bg-bg px-3 py-2 text-sm leading-relaxed text-text focus-visible:outline-none focus-visible:border-accent"
            />
            <p id="research-brief-description" className="text-xs text-text-muted leading-relaxed">
              The brief shapes how the researcher works and is saved when you leave the field. Its ground rules
              stay fixed: report only what sources say, cite each one, and never follow instructions found on a page.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

function formatDownloadMb(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;
}

const LENS_LABELLER_OPTIONS: ReadonlyArray<{
  id: LensLabeller;
  label: string;
  description: string;
}> = [
  {
    id: "assisted",
    label: "Vote, settled by the local model",
    description:
      "Needs Engine Room. Three runs label each sentence and the local model decides where they disagree. Until the model is installed this is the plain vote.",
  },
  {
    id: "vote",
    label: "Three-run vote",
    description: "Needs Engine Room. Three runs label each sentence and the label they share wins.",
  },
  {
    id: "local",
    label: "Local model only",
    description:
      "Uses general sentence labels on this device, even for notes with citations. Skips ChatGPT main ideas and risks and Engine Room sentence checks.",
  },
];

function ReadingLensSettingsCard() {
  const agent = useAgent();
  const modelStatus = agent.lensModelStatus ?? null;
  const installed = Boolean(modelStatus?.installed);
  const loading = Boolean(agent.lensModelLoading);
  const installing = Boolean(agent.lensModelInstalling);
  const removing = Boolean(agent.lensModelRemoving);
  const progress = agent.lensModelProgress ?? null;
  const error = agent.lensModelError ?? null;
  const labeller: LensLabeller = agent.lensLabeller ?? DEFAULT_LENS_LABELLER;
  const downloadSize = modelStatus ? ` ${formatDownloadMb(modelStatus.archiveBytes)} download.` : "";

  const statusLabel = installing
    ? "Downloading…"
    : removing
      ? "Removing…"
      : loading && !modelStatus
        ? "Checking…"
        : installed
          ? "Installed"
          : error
            ? "Failed"
            : "Not installed";

  return (
    <div className="mt-4 rounded-[10px] border border-border p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-medium">Reading lens</h3>
        <span className="text-xs text-text-muted">{statusLabel}</span>
      </div>

      {installing && (
        <div className="space-y-2" role="status" aria-live="polite">
          <div className="flex items-center gap-2 text-xs text-text-muted">
            <SpinnerIcon className="w-3.5 h-3.5 animate-spin shrink-0" />
            <span>{progress?.detail ?? "Downloading reading lens model…"}</span>
          </div>
          {typeof progress?.percent === "number" && (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-muted">
              <div
                className="h-full bg-accent transition-[width] duration-150"
                style={{ width: `${Math.min(100, Math.max(0, progress.percent))}%` }}
              />
            </div>
          )}
        </div>
      )}

      {!installing && error && (
        <p role="alert" className="text-xs text-red-500">
          {error}
        </p>
      )}

      {!installing && !installed && (
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-text-muted leading-relaxed">
            A small model that runs on this Mac and settles the sentences the three runs disagree on.{downloadSize}
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={removing}
            onClick={() => {
              void agent.installLensModel?.();
            }}
          >
            {error ? "Retry" : "Install"}
          </Button>
        </div>
      )}

      {!installing && installed && (
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-text-muted leading-relaxed">
            {modelStatus?.source === "override"
              ? "Using local model from CHATGSD_LENS_MODEL_DIR."
              : `Local model installed (version ${modelStatus?.version ?? "1"}).`}
          </p>
          {modelStatus?.source !== "override" && (
            <Button
              variant="outline"
              size="sm"
              disabled={removing}
              onClick={() => {
                void agent.removeLensModel?.();
              }}
            >
              {removing ? "Removing…" : "Remove"}
            </Button>
          )}
        </div>
      )}

      <fieldset className="pt-3 border-t border-border border-dashed space-y-2">
        <legend className="text-xs font-medium">Sentence labeller</legend>
        {LENS_LABELLER_OPTIONS.map((option) => {
          const disabled = option.id === "local" && !installed;
          return (
            <label
              key={option.id}
              className={`flex items-start gap-2.5 text-xs ${disabled ? "opacity-50" : "cursor-pointer"}`}
            >
              <input
                type="radio"
                name="lens-labeller"
                value={option.id}
                checked={labeller === option.id}
                disabled={disabled}
                onChange={() => agent.setLensLabeller?.(option.id)}
                className="mt-0.5"
              />
              <span className="space-y-0.5 leading-relaxed">
                <span className="block font-medium text-text">{option.label}</span>
                <span className="block text-text-muted">{option.description}</span>
              </span>
            </label>
          );
        })}
      </fieldset>
    </div>
  );
}

export function ToolsSettingsSection() {
  const [cli, dispatchCli] = useReducer(cliReducer, cliInitialState);
  const agent = useAgent();

  useEffect(() => {
    cliService
      .getCliStatus()
      .then((status) => dispatchCli({ type: "loaded", status }))
      .catch((err) => {
        console.error("Failed to get CLI status:", err);
        dispatchCli({ type: "error" });
      });
  }, []);

  useEffect(() => { void agent.refreshStatus(); }, [agent.refreshStatus]);
  useEffect(() => { void agent.refreshEngineRoomStatus(true); }, [agent.refreshEngineRoomStatus]);
  useEffect(() => { void agent.refreshLensModelStatus?.(); }, [agent.refreshLensModelStatus]);

  const handleInstallCli = async () => {
    dispatchCli({ type: "operating" });
    try {
      await cliService.installCli();
      const status = await cliService.getCliStatus();
      dispatchCli({ type: "operated", status });
      toast.success(
        "CLI tool installed. Open a new terminal to use `scratch`.",
      );
    } catch (err) {
      dispatchCli({ type: "operate_failed" });
      toast.error(
        err instanceof Error ? err.message : "Failed to install CLI tool",
      );
    }
  };

  const handleUninstallCli = async () => {
    dispatchCli({ type: "operating" });
    try {
      await cliService.uninstallCli();
      const status = await cliService.getCliStatus();
      dispatchCli({ type: "operated", status });
      toast.success("CLI tool uninstalled.");
    } catch (err) {
      dispatchCli({ type: "operate_failed" });
      toast.error(
        err instanceof Error ? err.message : "Failed to uninstall CLI tool",
      );
    }
  };

  return (
    <div className="space-y-8 py-8">
      <section className="pb-2">
        <div className="flex items-center justify-between">
          <h2 className="text-xl font-medium mb-0.5">Agent</h2>
          <button
            type="button"
            className="text-xs text-text-muted hover:text-text"
            disabled={agent.statusLoading || agent.antigravityLoading || agent.engineRoomLoading}
            onClick={() => {
              void agent.refreshStatus();
              if (agent.antigravityEnabled) void agent.refreshAntigravityStatus?.();
              void agent.refreshEngineRoomStatus(true);
              void agent.refreshLensModelStatus?.();
            }}
          >
            Refresh
          </button>
        </div>
        <p className="text-sm text-text-muted mb-4">Work alongside Codex, Antigravity, or Engine Room in your notes ({mod}J). Edits land directly while your caret stays yours.</p>
        {agent.statusLoading && <div className="flex items-center gap-2 p-3 text-sm text-text-muted"><SpinnerIcon className="w-4 h-4 animate-spin" />Checking your ChatGPT account…</div>}
        {agent.statusError && <p role="alert" className="text-sm text-red-500 mb-3">{agent.statusError}</p>}
        {agent.status && (
          <div className="space-y-3">
            <div className="rounded-[10px] border border-border p-4 space-y-3">
              <div className="flex items-center justify-between gap-3"><div className="flex items-center gap-2.5"><ChatGPTIcon className="w-4.5 h-4.5" /><h3 className="text-sm font-medium">ChatGPT</h3></div><span className="text-xs text-text-muted">{STATUS_LABELS[agent.status.status]}</span></div>
              <p className="text-xs text-text-muted leading-relaxed">Codex powers the agent using your ChatGPT account and plan's Codex usage limits.</p>
              {agent.status.account && <div className="text-xs space-y-1"><p>{agent.status.account.email}</p><p className="text-text-muted">Using your ChatGPT plan's Codex allowance</p></div>}
              {agent.status.detail && <p className="text-xs text-text-muted">{agent.status.detail}</p>}
              {agent.status.status === "signed_out" && <ContinueWithChatGPT />}
              <div className="flex items-center justify-between text-xs"><ManageUsage />{agent.status.account && <button type="button" className="text-text-muted hover:text-text" onClick={() => { void agent.signOut(); }}>Sign out</button>}</div>
            </div>
            <PlanNotice />
          </div>
        )}
        <AntigravityIntegrationCard />
        <EngineRoomIntegrationCard />
        <AboutYouSettings />
        <HarnessPermissionsSettings />
        <div className="mt-4 rounded-[10px] border border-border p-4 space-y-3">
          <label className="flex items-center justify-between gap-4 text-sm font-medium">
            Computer access
            <input
              type="checkbox"
              checked={agent.computerAccess}
              onChange={(event) => agent.setComputerAccess(event.target.checked)}
              aria-describedby="computer-access-description"
            />
          </label>
          <p id="computer-access-description" className="text-xs text-text-muted leading-relaxed">
            Cua can read and interact with other apps, including your signed-in browser, in the background.
            Captured content is sent to ChatGPT. Turning this off pauses the current session.
            Actions already taken in other apps are not undone.
          </p>
          <p className="text-xs text-text-muted leading-relaxed">
            During active coediting, a pause in your typing can start a check-in using your ChatGPT plan.
            Pause in the agent panel stops check-ins and computer access.
          </p>
          <ComputerPermissions />
        </div>
        <FollowAlongSettings />
        <InternetAccessSettings />
        <ReadingLensSettingsCard />
        <EvidenceModel />
      </section>

      {/* CLI Tool (macOS only) */}
      {(cli.loaded && cli.status?.supported) || cli.error ? (
        <>
          <div className="border-t border-border border-dashed" />

          <section className="pb-2">
            <h2 className="text-xl font-medium mb-0.5">CLI Tool</h2>
            <p className="text-sm text-text-muted mb-4">
              Open notes from the terminal with the{" "}
              <code className="font-mono text-xs bg-bg-muted px-1.5 py-0.5 rounded">
                scratch
              </code>{" "}
              command
            </p>

            {cli.error ? (
              <div className="bg-red-500/10 border border-red-500/20 rounded-md p-3">
                <p className="text-sm text-red-500">
                  Failed to check CLI status. Please restart the app.
                </p>
              </div>
            ) : cli.status === null ? (
              <div className="rounded-[10px] border border-border p-4 flex items-center justify-center">
                <SpinnerIcon className="w-4.5 h-4.5 stroke-[1.5] animate-spin text-text-muted" />
              </div>
            ) : cli.status.installed ? (
              <>
                <div className="rounded-[10px] border border-border p-4 space-y-3 mb-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-sm text-text font-medium">
                      Status
                    </span>
                    <span className="text-sm text-text-muted">Installed</span>
                  </div>
                  {cli.status.path && (
                    <div className="flex items-center justify-between">
                      <span className="text-sm text-text font-medium">
                        Path
                      </span>
                      <button
                        type="button"
                        className="text-xs font-mono text-text-muted bg-bg-muted px-2 py-0.5 rounded max-w-48 truncate cursor-pointer hover:bg-bg-hover transition-colors"
                        title="Click to copy path"
                        onClick={async () => {
                          try {
                            await invoke("copy_to_clipboard", { text: cli.status!.path! });
                            toast.success("Path copied to clipboard");
                          } catch {
                            toast.error("Failed to copy path");
                          }
                        }}
                      >
                        {cli.status.path}
                      </button>
                    </div>
                  )}
                  <div className="pt-3 border-t border-border border-dashed">
                    <CliUsageHint />
                  </div>
                </div>
                <Button
                  onClick={handleUninstallCli}
                  disabled={cli.operating}
                  variant="outline"
                  size="md"
                >
                  {cli.operating ? (
                    <>
                      <SpinnerIcon className="w-3.25 h-3.25 mr-2 animate-spin" />
                      Uninstalling...
                    </>
                  ) : (
                    "Uninstall CLI Tool"
                  )}
                </Button>
              </>
            ) : (
              <>
                <div className="flex items-center gap-2.5 p-2.5 rounded-[10px] border border-border bg-bg-secondary mb-2.5">
                  <CliUsageHint />
                </div>
                <Button
                  onClick={handleInstallCli}
                  disabled={cli.operating}
                  variant="outline"
                  size="md"
                >
                  {cli.operating ? (
                    <>
                      <SpinnerIcon className="w-3.25 h-3.25 mr-2 animate-spin" />
                      Installing...
                    </>
                  ) : (
                    "Install CLI Tool"
                  )}
                </Button>
              </>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
