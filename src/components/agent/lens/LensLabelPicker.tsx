import { labelChange, type LabelChange } from "../../../lib/agent/lens/feedback";
import { LABEL_GROUPS, LENS_GUIDE } from "../../../lib/agent/lens/guide";
import type { WriterLabel } from "../../../lib/agent/lens/types";
import { LensGlyph } from "./LensGlyph";

/**
 * Every label a writer can give a line, grouped as the guide groups them. A
 * line holds one label per family, so picking one replaces its family's
 * label, and pressing a pressed one takes it back.
 */
export function LensLabelPicker({
  current,
  onPick,
}: {
  /** The labels every line shares. */
  current: readonly WriterLabel[];
  onPick: (change: LabelChange) => void;
}) {
  return (
    <div className="lens-picker" role="group" aria-label="Label as">
      {LABEL_GROUPS.map((group) => (
        <div key={group.title} className="lens-picker-group">
          <div className="lens-picker-group-title">{group.title}</div>
          <div className="lens-picker-chips">
            {group.labels.map((label) => {
              const entry = LENS_GUIDE[label];
              const pressed = current.includes(label);
              return (
                <button
                  key={label}
                  type="button"
                  className={`lens-chip lens-tone-${entry.tone}`}
                  aria-pressed={pressed}
                  title={entry.means}
                  // Keep the writer's selection and focus in the note.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onPick(labelChange(label, !pressed))}
                >
                  <LensGlyph kind={label} className="lens-chip-glyph" />
                  {entry.title}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
