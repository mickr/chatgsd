import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useAgent } from "../../context/AgentContext";
import type { WorkspaceProfile } from "../../lib/agent/workspaceProfile";
import { errorMessage } from "../../services/agent";

const resources = [
  ["projects", "Linked projects", "Files in project folders linked outside this notes folder."],
  ["skills", "Global skills", "Instructions from skills installed across workspaces."],
  ["mcp", "MCP servers", "Configured servers and their tool permissions."],
  ["computer", "Computer access", "Other apps, including your signed-in browser."],
  ["research", "Research settings", "Internet access, researcher model and research brief."],
] as const;

export function WorkspaceProfileSettings({ folder }: { folder: string }) {
  const { status, engineRoomStatus, antigravityStatus } = useAgent();
  const scope = JSON.stringify([folder, status?.account?.email, engineRoomStatus?.account?.email,
    engineRoomStatus?.serverUrl, antigravityStatus?.status]);
  return <ProfileControls key={scope} folder={folder} />;
}

function ProfileControls({ folder }: { folder: string }) {
  const [profile, setProfile] = useState<WorkspaceProfile | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    invoke<WorkspaceProfile>("agent_workspace_profile", { folder }).then(
      (saved) => { if (active) setProfile(saved); },
      (reason) => { if (active) setError(errorMessage(reason)); },
    );
    return () => { active = false; };
  }, [folder, attempt]);

  async function save(profile: WorkspaceProfile) {
    setSaving(true);
    setError(null);
    try {
      setProfile(await invoke<WorkspaceProfile>("agent_set_workspace_profile", { folder, profile }));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-3 pb-2">
      <h2 className="text-xl font-medium">Workspace isolation</h2>
      {error && (
        <p role="alert" className="text-sm text-text">
          Couldn’t {profile ? "save" : "load"} workspace settings: {error}{" "}
          <button type="button" className="underline" onClick={() => {
            setProfile(null);
            setError(null);
            setAttempt((value) => value + 1);
          }}>Reload</button>
        </p>
      )}
      {!profile && !error && <p role="status" className="text-sm text-text-muted">Loading workspace settings…</p>}
      {profile && (
        <fieldset disabled={saving} className="space-y-3">
          <label className="flex items-center justify-between gap-4 text-sm font-medium">
            Isolate this notes folder
            <input type="checkbox" checked={profile.isolated} onChange={() => {
              const isolated = !profile.isolated;
              void save({ ...profile, isolated, projects: !isolated, skills: !isolated,
                mcp: !isolated, computer: !isolated, research: !isolated });
            }} />
          </label>
          <p className="text-sm text-text-muted">
            {profile.isolated
              ? "Only checked resources are shared with this workspace. Turn off isolation to share all five."
              : "All five global resources are shared. Turning on isolation starts with none shared."}{" "}
            Global permissions still apply.
          </p>
          {resources.map(([key, label, description]) => (
            <label key={key} className="flex items-center justify-between gap-4 text-sm">
              <span>{label}<span className="block text-xs text-text-muted">{description}</span></span>
              <input type="checkbox" aria-label={label} disabled={!profile.isolated}
                checked={!profile.isolated || profile[key]}
                onChange={(event) => void save({ ...profile, [key]: event.target.checked })} />
            </label>
          ))}
        </fieldset>
      )}
    </section>
  );
}
