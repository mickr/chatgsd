import { memo, useEffect, useRef } from "react";
import type { Skill } from "../../services/agent";

export const skillOptionId = (listId: string, index: number) => `${listId}-${index}`;

/** The skill's name with the part matching the query marked. */
function SkillName({ name, query }: { name: string; query: string }) {
  const start = query ? name.indexOf(query.toLowerCase()) : -1;
  if (start < 0) return <>/{name}</>;
  return (
    <>
      /{name.slice(0, start)}
      <mark>{name.slice(start, start + query.length)}</mark>
      {name.slice(start + query.length)}
    </>
  );
}

/**
 * The skills the composer's leading `/command` can complete to, rising directly
 * out of the composer box. Focus never leaves the composer: arrow keys move the
 * highlight, and rows take the pointer without taking focus.
 */
export const SkillMenu = memo(function SkillMenu({
  id,
  skills,
  query,
  active,
  empty,
  onHighlight,
  onPick,
}: {
  id: string;
  skills: Skill[];
  query: string;
  active: number;
  /** Shown in place of the list when nothing matches. */
  empty: string;
  onHighlight: (index: number) => void;
  onPick: (name: string) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView?.({ block: "nearest" });
  }, [active, skills]);
  return (
    <div className="agent-skill-menu">
      <div className="agent-skill-menu-label" aria-hidden="true">Skills</div>
      <div ref={list} id={id} role="listbox" aria-label="Skills" className="agent-skill-menu-list">
        {skills.length === 0 ? (
          <p className="agent-skill-menu-empty">{empty}</p>
        ) : skills.map((skill, index) => (
          <div
            key={skill.name}
            id={skillOptionId(id, index)}
            role="option"
            aria-selected={index === active}
            className="agent-skill-menu-item"
            // Keeps focus, and the caret, in the composer.
            onMouseDown={(event) => event.preventDefault()}
            onMouseMove={() => { if (index !== active) onHighlight(index); }}
            onClick={() => onPick(skill.name)}
          >
            <span className="agent-skill-menu-name"><SkillName name={skill.name} query={query} /></span>
            {skill.description && <span className="agent-skill-menu-description">{skill.description}</span>}
          </div>
        ))}
      </div>
    </div>
  );
});
