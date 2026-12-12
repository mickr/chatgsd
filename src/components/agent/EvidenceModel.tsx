import { useEffect, useState, type ReactNode } from "react";
import { errorMessage } from "../../services/agent";
import { evidenceModelStatus, installEvidenceModel, removeEvidenceModel, type EvidenceModelStatus } from "../../services/evidence";
import { Button } from "../ui";

const modelChanged = new EventTarget();

// In Ideas, replace the installer with the local form as soon as it's ready.
export function EvidenceModel({ children }: { children?: ReactNode }) {
  const [status, setStatus] = useState<EvidenceModelStatus>();
  const [operation, setOperation] = useState<"install" | "remove">();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const downloading = operation === "install" || status?.progress != null;

  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    async function refresh() {
      try {
        const next = await evidenceModelStatus();
        if (!live) return;
        setStatus(next);
        if (next.progress != null || operation === "install") timer = window.setTimeout(refresh, 800);
      } catch (e) {
        if (live) {
          setStatus(undefined);
          setError(errorMessage(e));
        }
      }
    }
    void refresh();
    const changed = () => setRevision(n => n + 1);
    modelChanged.addEventListener("change", changed);
    return () => {
      live = false;
      window.clearTimeout(timer);
      modelChanged.removeEventListener("change", changed);
    };
  }, [revision, operation]);

  async function change() {
    const remove = !!status?.installed;
    setOperation(remove ? "remove" : "install");
    setError("");
    try {
      if (remove) await removeEvidenceModel();
      else await installEvidenceModel();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setOperation(undefined);
      modelChanged.dispatchEvent(new Event("change"));
    }
  }

  if (status?.installed && children) return <>{children}</>;
  return (
    <div className="mt-4 rounded-[10px] border border-border p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-medium">Local evidence model</h3>
        <span className="text-xs text-text-muted" role="status">
          {operation === "remove" ? "Removing…" : downloading ? `Downloading ${status?.progress ?? 0}%` :
            status?.installed ? "Installed" : status ? "Not installed" : error ? "Unavailable" : "Checking…"}
        </span>
      </div>
      <p className="text-xs text-text-muted leading-relaxed">
        Local check in Ideas compares a claim with a passage on this device.
        Other Ideas actions still use your selected provider. With this model installed, ChatGSD also checks supported claims with one quote locally.
      </p>
      {status && !status.installed && <p className="text-xs text-text-muted leading-relaxed">
        Downloads DeBERTa v3 Large from Hugging Face ({Math.ceil(status.bytes / 1_000_000)} MB). No document text is sent for the download.
      </p>}
      {error && <p className="text-xs text-text" role="alert">{error}</p>}
      {!status && error && !operation && <Button type="button" variant="outline" size="sm"
        onClick={() => { setError(""); setRevision(n => n + 1); }}>Retry</Button>}
      {status && <Button type="button" variant="outline" size="sm" disabled={!!operation || downloading}
        onClick={() => void change()}>{status.installed ? "Remove model" : "Install model"}</Button>}
    </div>
  );
}
