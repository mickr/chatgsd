import type { LineVerdict } from "../../../lib/agent/lens/feedback";
import { ThumbsDownIcon, ThumbsUpIcon } from "../../icons";

/** A thumbs-up and a thumbs-down. Pressing the pressed one withdraws the verdict. */
export function LensThumbs({
  verdict,
  wantedLabel,
  unwantedLabel,
  onRate,
}: {
  verdict: LineVerdict | null;
  wantedLabel: string;
  unwantedLabel: string;
  onRate: (verdict: LineVerdict | null) => void;
}) {
  const press = (pressed: LineVerdict) => onRate(verdict === pressed ? null : pressed);
  return (
    <span className="agent-lens-thumbs">
      <button
        type="button"
        className="agent-lens-thumb"
        aria-label={wantedLabel}
        title={wantedLabel}
        aria-pressed={verdict === "wanted"}
        onClick={() => press("wanted")}
      >
        <ThumbsUpIcon className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        className="agent-lens-thumb"
        aria-label={unwantedLabel}
        title={unwantedLabel}
        aria-pressed={verdict === "unwanted"}
        onClick={() => press("unwanted")}
      >
        <ThumbsDownIcon className="w-3.5 h-3.5" />
      </button>
    </span>
  );
}
