import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { CitationReview, Claim, IdeaReport, Source } from "../../../lib/agent/ideas/types";
import { sanitizeIdeaMarkdown } from "../../../lib/agent/ideas/workflow";
import { citationSection } from "../../../lib/agent/ideas/passages";
import { errorMessage, openExternalUrl } from "../../../services/agent";
import { MarkdownPreview } from "../AgentMarkdown";
import "./IdeaReportView.css";

const VIEWS = ["Map", "Design", "Evidence"] as const;
type View = (typeof VIEWS)[number];

const STATUS: Record<Claim["status"], string> = {
  supported: "Supported",
  disputed: "Disputed",
  hypothesis: "Hypothesis",
  unsupported: "Unsupported",
  decision: "Decision",
};

const VERDICT: Record<CitationReview["verdict"], string> = {
  supports: "Supports the claim",
  partial: "Supports part of the claim",
  contradicts: "Contradicts the claim",
  unrelated: "Unrelated",
  inconclusive: "Inconclusive",
  unchecked: "Check unavailable",
};

const SOURCE_KIND: Record<Source["kind"], string> = {
  paste: "Pasted text",
  url: "Web page",
  pdf: "PDF",
  note: "Note",
  project: "Project file",
  service: "Connected source",
};

type MapNode = { id: string; label: string };
type MapEdge = { from: string; to: string; label: string };
type IdeaMap = { start: MapNode; nodes: Map<string, MapNode>; edges: MapEdge[]; code: string };

function parseMap(code: string): IdeaMap | null {
  const [header, ...lines] = code.trim().split(/\r?\n/);
  if (header.trim() !== "flowchart TD") return null;
  const nodes = new Map<string, MapNode>();
  const edges: MapEdge[] = [];
  const clean = ["flowchart TD"];
  for (const line of lines) {
    const row = line.trim();
    if (!row) continue;
    const node = /^(N\d+)\["([^"<>&\x60\\\[\]{}|#%();\x00-\x1f\x7f]+)"\]$/.exec(row);
    if (node) {
      const [, id, rawLabel] = node;
      const label = rawLabel.trim();
      if (!label || nodes.has(id)) return null;
      nodes.set(id, { id, label });
      clean.push(`  ${id}["${label}"]`);
      continue;
    }
    const edge = /^(N\d+)\s+-->(?:\|([^"<>&\x60\\\[\]{}|#%();\x00-\x1f\x7f]+)\|)?\s+(N\d+)$/.exec(row);
    if (!edge) return null;
    const [, from, rawLabel, to] = edge;
    const label = rawLabel?.trim() ?? "";
    edges.push({ from, to, label });
    clean.push(`  ${from} -->${label ? `|${label}|` : ""} ${to}`);
  }
  const start = nodes.values().next().value;
  if (!start || edges.some(({ from, to }) => !nodes.has(from) || !nodes.has(to))) return null;
  return { start, nodes, edges, code: clean.join("\n") };
}

function MapView({ map, onDevelop }: { map: IdeaMap; onDevelop?: (focus: string) => void }) {
  const [selected, setSelected] = useState<string>();
  const active = map.nodes.get(selected ?? "") ?? map.start;
  const jumpToBranch = useRef(false);
  const center = useRef<HTMLParagraphElement>(null);

  useLayoutEffect(() => {
    if (!jumpToBranch.current) return;
    jumpToBranch.current = false;
    center.current?.focus();
  }, [active.id]);

  const parents = map.edges.filter(({ from, to }) => to === active.id && from !== active.id);
  const branches = map.edges.filter(({ from }) => from === active.id);

  function neighbors(label: string, edges: MapEdge[], direction: "from" | "to") {
    if (edges.length === 0) return null;
    return (
      <div className="idea-report-map-relations" data-direction={direction}>
        <p className="idea-report-map-direction">{label}</p>
        <ul className="idea-report-map-branches" aria-label={label}>
          {edges.map((edge, index) => {
            const id = edge[direction];
            return (
              <li key={index}>
                <button
                  type="button"
                  aria-current={id === active.id || undefined}
                  onClick={() => {
                    if (id === active.id) return;
                    jumpToBranch.current = true;
                    setSelected(id);
                  }}
                >
                  {edge.label && <span>{edge.label}</span>}
                  {map.nodes.get(id)?.label}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  return (
    <div className="idea-report-map">
      {neighbors("Leads here", parents, "from")}
      <p ref={center} tabIndex={-1} className="idea-report-map-center">
        {active.label}
      </p>
      {neighbors("Branches", branches, "to")}
      <div className="idea-report-map-actions">
        {map.nodes.size > 1 && (
          <select aria-label="Jump to map node" value={active.id} onChange={(event) => setSelected(event.currentTarget.value)}>
            {[...map.nodes.values()].map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          </select>
        )}
        {onDevelop && (
          <button type="button" className="idea-report-button" onClick={() => onDevelop(active.label)}>
            Develop branch
          </button>
        )}
      </div>
    </div>
  );
}

function sourceUrl(source: Source): string | undefined {
  if (source.kind !== "url" || !source.origin) return;
  try {
    const url = new URL(source.origin);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) {
      return url.href;
    }
  } catch {
    return;
  }
}

function location(source: Source, quote: string, offset: number) {
  let lines = "";
  if (source.startLine && (source.kind === "note" || source.kind === "project")) {
    const first = source.startLine + (source.text.slice(0, offset).match(/\n/g)?.length ?? 0);
    const last = first + (quote.match(/\n/g)?.length ?? 0);
    lines = first === last ? ` · L${first}` : ` · L${first}–${last}`;
  }
  const captured = /^\d{4}-\d\d-\d\d/.exec(source.capturedAt)?.[0];
  return lines + (captured ? ` · ${captured}` : "");
}

function verifiedQuotes(claim: Claim, sources: Map<string, Source>) {
  return claim.citations.flatMap(({ sourceId, quote, review }) => {
    const source = sources.get(sourceId);
    const offset = source?.text.indexOf(quote) ?? -1;
    return source && quote.trim() && offset >= 0
      ? [{ source, quote, review, offset, section: citationSection(source.text, offset) }] : [];
  });
}

function claimStatus(claim: Claim, matchingQuotes: number) {
  if (claim.status === "supported" || claim.status === "disputed") {
    if (!matchingQuotes || matchingQuotes !== claim.citations.length) return STATUS.unsupported;
    if (claim.citations.some(c => !c.review)) return "Unreviewed";
  }
  return STATUS[claim.status];
}

function EvidenceView({ report, sources, onDevelop }: {
  report: IdeaReport;
  sources: Map<string, Source>;
  onDevelop?: (focus: string) => void;
}) {
  return (
    <div className="idea-report-evidence">
      {report.claims.length === 0 && <p className="idea-report-muted">No claims recorded.</p>}
      {report.claims.map((claim, index) => {
        const quotes = verifiedQuotes(claim, sources);
        const status = claimStatus(claim, quotes.length);
        return (
          <details className="idea-report-claim" key={index}>
            <summary>
              <span className="idea-report-claim-heading">
                <span className="idea-report-status" data-status={status}>{status}</span>
                <span>{claim.text}</span>
              </span>
            </summary>
            <div className="idea-report-claim-body">
              {claim.reason && !quotes.some(q => q.review?.reason === claim.reason) && <p>{claim.reason}</p>}
              {quotes.map(({ source, quote, review, offset, section }, quoteIndex) => (
                <figure key={quoteIndex}>
                  <blockquote>{quote}</blockquote>
                  <figcaption>{source.title}{section && ` · ${section}`}{location(source, quote, offset)}</figcaption>
                  <p><strong>{review ? VERDICT[review.verdict] : "Unreviewed"}</strong> {review?.reason}</p>
                  {source.text !== quote && <details>
                    <summary>Show context</summary>
                    <p>{source.text.slice(Math.max(0, offset - 320), offset)}<mark>{quote}</mark>
                      {source.text.slice(offset + quote.length, offset + quote.length + 320)}</p>
                  </details>}
                </figure>
              ))}
              {quotes.length < claim.citations.length && <p className="idea-report-muted">Some quoted passages are unavailable.</p>}
              {claim.test && <p><strong>Test</strong> {claim.test}</p>}
              {onDevelop && (
                <button type="button" className="idea-report-button" onClick={() => onDevelop(claim.text)}>
                  Develop claim
                </button>
              )}
            </div>
          </details>
        );
      })}
      {report.gaps.length > 0 && (
        <section className="idea-report-evidence-section" aria-label="Gaps">
          <h4>Gaps</h4>
          <ul>{report.gaps.map((gap, index) => <li key={index}>{gap}</li>)}</ul>
        </section>
      )}
      {sources.size > 0 && (
        <section className="idea-report-evidence-section" aria-label="Sources">
          <h4>Sources</h4>
          <ul className="idea-report-sources">
            {[...sources.values()].map((source) => {
              const url = sourceUrl(source);
              return (
                <li key={source.id}>
                  {url ? (
                    <button
                      type="button"
                      className="idea-report-source-link"
                      onClick={() => void openExternalUrl(url).catch((error) => toast.error(errorMessage(error)))}
                      title={url}
                    >
                      {source.title}
                    </button>
                  ) : <span>{source.title}</span>}
                  <small>{SOURCE_KIND[source.kind]}{source.truncated ? " · Excerpt" : ""}</small>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}

function inlineMarkdown(text: string) {
  const line = text.replace(/\s*\r?\n\s*/g, " ").trim();
  if (!/[<>`*_~\[\]\\|$]/.test(line)) return line;
  // TipTap drops backslash escapes and shows numeric entities literally.
  const width = Math.max(0, ...(line.match(/`+/g) ?? []).map(run => run.length)) + 1;
  const fence = "`".repeat(width);
  return `${fence} ${line} ${fence}`;
}

export function insertionMarkdown(report: IdeaReport, sources: Map<string, Source>) {
  const map = parseMap(report.map);
  const design = sanitizeIdeaMarkdown(report.markdown);
  const sections = [design];
  if (map) sections.push(`## Idea map\n\n\`\`\`mermaid\n${map.code}\n\`\`\``);
  if (report.claims.length) {
    const claims = report.claims.map((claim) => {
      const quotes = verifiedQuotes(claim, sources);
      const status = claimStatus(claim, quotes.length);
      const bullets = [`- **${status}** ${inlineMarkdown(claim.text)}`];
      if (claim.reason && !quotes.some(q => q.review?.reason === claim.reason)) bullets.push(`  - ${inlineMarkdown(claim.reason)}`);
      if (claim.test) bullets.push(`  - **Test** ${inlineMarkdown(claim.test)}`);
      for (const { source, quote, review, offset, section } of quotes) {
        const title = inlineMarkdown(source.title);
        const url = sourceUrl(source);
        const reference = url ? `[${title}](<${url}>)` : title;
        bullets.push(`  - “${inlineMarkdown(quote)}” · ${reference}${section ? " · " + inlineMarkdown(section) : ""}${location(source, quote, offset)}`);
        bullets.push(review ? `    - **${VERDICT[review.verdict]}** ${inlineMarkdown(review.reason)}` : "    - **Unreviewed**");
      }
      return bullets.join("\n");
    });
    sections.push(`## Evidence\n\n${claims.join("\n")}`);
  }
  if (report.gaps.length) sections.push(`## Gaps\n\n${report.gaps.map((gap) => `- ${inlineMarkdown(gap)}`).join("\n")}`);
  return sections.join("\n\n");
}

export function IdeaReportView({ report, sources, onDevelop, onInsert, stale = false }: {
  report: IdeaReport;
  sources: Source[];
  onDevelop?: (focus: string) => void;
  onInsert?: (markdown: string) => void;
  stale?: boolean;
}) {
  const id = useId();
  const map = useMemo(() => parseMap(report.map), [report.map]);
  const [view, setView] = useState<View>(() => map ? "Map" : "Design");
  const tabButtons = useRef<(HTMLButtonElement | null)[]>([]);
  const design = useMemo(() => sanitizeIdeaMarkdown(report.markdown), [report.markdown]);
  const sourcesById = useMemo(() => new Map(sources.map((source) => [source.id, source])), [sources]);
  const needsReview = report.claims.some(c => c.status === "unsupported" || c.status === "disputed" ||
    c.citations.some(q => q.review && !["supports", "partial"].includes(q.review.verdict)));

  return (
    <section className="idea-report" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="idea-report-title">{report.title}</h3>
      {stale && <p className="idea-report-stale" role="status">Sources changed. Revisit this report before using its findings.</p>}
      {needsReview && <p className="idea-report-muted" role="status">Some claims need review. See Evidence for the reasons.</p>}
      <div className="idea-report-tabs" role="tablist" aria-label="Idea report">
        {VIEWS.map((name, index) => (
          <button
            key={name}
            type="button"
            ref={(element) => { tabButtons.current[index] = element; }}
            role="tab"
            tabIndex={view === name ? 0 : -1}
            aria-selected={view === name}
            aria-controls={`${id}-${name}-panel`}
            id={`${id}-${name}-tab`}
            onClick={() => setView(name)}
            onKeyDown={(event) => {
              const count = VIEWS.length;
              const positions: Record<string, number> = {
                ArrowLeft: (index + count - 1) % count,
                ArrowRight: (index + 1) % count,
                Home: 0,
                End: count - 1,
              };
              const next = positions[event.key];
              if (next === undefined) return;
              event.preventDefault();
              setView(VIEWS[next]);
              tabButtons.current[next]?.focus();
            }}
          >
            {name}
          </button>
        ))}
      </div>
      <div className="idea-report-body">
        <div role="tabpanel" tabIndex={0} id={`${id}-Map-panel`} aria-labelledby={`${id}-Map-tab`} hidden={view !== "Map"}>
          {map ? <MapView key={map.code} map={map} onDevelop={onDevelop} /> : <p className="idea-report-muted">Map unavailable.</p>}
        </div>
        <div role="tabpanel" tabIndex={0} id={`${id}-Design-panel`} aria-labelledby={`${id}-Design-tab`} hidden={view !== "Design"}>
          {view === "Design" && (design ? <MarkdownPreview text={design} /> : <p className="idea-report-muted">No design draft.</p>)}
        </div>
        <div role="tabpanel" tabIndex={0} id={`${id}-Evidence-panel`} aria-labelledby={`${id}-Evidence-tab`} hidden={view !== "Evidence"}>
          <EvidenceView report={report} sources={sourcesById} onDevelop={onDevelop} />
        </div>
      </div>
      {onInsert && !stale && design && (
        <footer className="idea-report-footer">
          <button
            type="button"
            className="idea-report-button idea-report-insert"
            onClick={() => onInsert(insertionMarkdown(report, sourcesById))}
          >
            Insert into note
          </button>
        </footer>
      )}
    </section>
  );
}
