import { useEffect, useRef } from "react";
import { LABEL_GROUPS, LENS_GUIDE } from "../../../lib/agent/lens/guide";
import { LensGlyph } from "./LensGlyph";

/** A sheet of cards, one per label, saying what each means and what to do about it. */
export function LensGuide({ onClose }: { onClose: () => void }) {
  const sheetRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (sheetRef.current?.contains(target) || target?.closest?.(".agent-lens-guide-toggle")) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [onClose]);

  return (
    <div ref={sheetRef} className="lens-guide" role="dialog" aria-label="What the lens labels mean">
      <div className="lens-guide-intro">
        <h2>What the lens is telling you</h2>
        <p>
          Each mark says what a line does for the note. Click one in the margin for its card, or select lines and label
          them yourself. Your labels train the next version of the lens.
        </p>
      </div>
      {LABEL_GROUPS.map((group) => (
        <section key={group.title} className="lens-guide-group">
          <header>
            <h3>{group.title}</h3>
            <p>{group.blurb}</p>
          </header>
          <div className="lens-guide-cards">
            {group.labels.map((label) => {
              const entry = LENS_GUIDE[label];
              return (
                <article key={label} className={`lens-guide-card lens-tone-${entry.tone}`}>
                  <div className="lens-guide-card-head">
                    <span className="lens-card-glyph">
                      <LensGlyph kind={label} />
                    </span>
                    <h4>{entry.title}</h4>
                  </div>
                  <p className="lens-guide-card-means">{entry.means}</p>
                  {entry.example && <p className="lens-guide-card-example">{entry.example}</p>}
                  <p className="lens-guide-card-ask">{entry.ask}</p>
                </article>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
