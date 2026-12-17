import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAgent } from "../../../context/AgentContext";
import { serializeDocument } from "../../../lib/agent/documentTools";
import { passageNumber, reportIntent, type ReportOptions } from "../../../lib/agent/ideas/chatScope";
import { continueResearch, investigateQuestion } from "../../../lib/agent/ideas/guided";
import type { Assignment, ResearchProgress } from "../../../lib/agent/ideas/research";
import { fingerprint, history, type History, type IdeaEntry } from "../../../lib/agent/ideas/sources";
import type { Source } from "../../../lib/agent/ideas/types";
import { sanitizeIdeaMarkdown } from "../../../lib/agent/ideas/workflow";
import { MarkdownPreview } from "../AgentMarkdown";
import { ResearchRun } from "./ResearchRoles";
import { errorMessage } from "../../../services/agent";
import type { ReferenceToken } from "../../../services/semantic";
import { appendToNote } from "./appendToNote";
import { checkedFindings } from "./IdeaReportView";
import { prepareReport, validateReport, type ReportDocument } from "./reportDocument";

type Request = ReportOptions & { question: string; references?: ReferenceToken[] };
type Outcome = "completed" | "stopped" | "failed" | "unsaved" | "needsReview";
type Job = { question: string; assignment?: Assignment; progress?: ResearchProgress; checked?: IdeaEntry };
type Pending = { question: string; entry: IdeaEntry; documentId: string };
const labels = { draft: "Reading sources", check: "Checking the answer", revise: "Revising", verify: "Verifying passages" };

function findings(entry: IdeaEntry) {
  return checkedFindings(entry.report, entry.sources);
}

function proposalBody(markdown: string) {
  return sanitizeIdeaMarkdown(markdown).replace(/^#{1,6} .*\n+/, "").trim();
}

function ideaLead(markdown: string) {
  const lead = proposalBody(markdown).split(/\n(?=#{1,6} )/)[0].trim();
  return lead.length > 600 ? lead.slice(0, 596).replace(/\s+\S*$/, "") + "…" : lead;
}

function summary(entry: IdeaEntry) {
  if (entry.intent !== "research") return ideaLead(entry.report.markdown) || entry.report.title;
  const lines = findings(entry).map(f => f.text.replace(/\s+/g, " ") + " " +
    [...new Set(f.quotes.map(q => "[" + (entry.sources.indexOf(q.source) + 1) + "]"))].join(" "));
  return lines.join("\n\n") || "I couldn’t verify a finding against the available passages.";
}

function passages(entry: IdeaEntry) {
  const refs = new Map<Source, Set<string>>();
  for (const finding of findings(entry)) for (const { source, quote } of finding.quotes) {
    if (!refs.has(source)) refs.set(source, new Set());
    refs.get(source)!.add(quote);
  }
  return [...refs].map(([source, quotes]) => ({ source, quotes: [...quotes], number: entry.sources.indexOf(source) + 1 }));
}

export function useChatResearch(doc: ReportDocument | null, open: (id: string) => void, preparing = false) {
  const agent = useAgent();
  const [entries, setEntries] = useState<IdeaEntry[]>([]);
  const [job, setJob] = useState<Job>();
  const [pending, setPending] = useState<Pending>();
  const [addedId, setAddedId] = useState<string>();
  const [savedId, setSavedId] = useState<string>();
  const [interrupted, setInterrupted] = useState(false);
  const [notice, setNotice] = useState("");
  const active = useRef<AbortController | null>(null);
  const token = doc?.profile.token;
  const noteId = doc?.noteId;
  const session = doc?.editor.storage.scratchDocument.session;
  const items = agent.conversation.items;
  const latestId = [...items].reverse().find(item => item.type === "text" && item.researchId);
  const lastId = latestId?.type === "text" ? latestId.researchId : undefined;
  const latest = entries.find(e => e.id === lastId);
  const last = items[items.length - 1];
  const busy = !!job;
  const { setResearchActive, prepareCompanionMessage } = agent;
  const occupied = busy || preparing;
  useLayoutEffect(() => {
    if (occupied) {
      setResearchActive(true);
      return () => setResearchActive(false);
    }
  }, [occupied, setResearchActive]);
  useLayoutEffect(() => {
    if (preparing) prepareCompanionMessage();
  }, [preparing, prepareCompanionMessage]);
  useLayoutEffect(() => {
    setEntries([]);
    setSavedId(undefined);
    setAddedId(undefined);
    setInterrupted(false);
    setNotice("");
    setPending(undefined);
    setJob(undefined);
    return () => { active.current?.abort(); active.current = null; };
  }, [noteId, token, session]);
  useEffect(() => {
    if (!doc || (!addedId && !notice.startsWith("The draft changed"))) return;
    const clear = () => {
      setAddedId(undefined);
      if (notice.startsWith("Added to the draft") || notice.startsWith("The draft changed")) setNotice("");
    };
    doc.editor.on("update", clear);
    return () => { doc.editor.off("update", clear); };
  }, [doc?.editor, addedId, notice]);
  useLayoutEffect(() => () => active.current?.abort(), [agent.webAccess, agent.model]);
  useLayoutEffect(() => {
    if (agent.conversation.runId && !agent.companionChecking) {
      setInterrupted(false);
      setNotice("");
    }
  }, [agent.conversation.runId, agent.companionChecking]);
  useEffect(() => {
    if (!noteId || !token || !lastId || latest) return;
    let live = true;
    void history(token, noteId).then(book => { if (live) setEntries(book.entries); })
      .catch(e => { if (live) setNotice(errorMessage(e)); });
    return () => { live = false; };
  }, [noteId, token, lastId, latest]);

  async function perform(question: string, action: (doc: ReportDocument, signal: AbortSignal) => Promise<Outcome | void>): Promise<Outcome> {
    if (!doc) {
      setNotice("Open a document in an allowed workspace to check sources.");
      return "failed";
    }
    if (active.current || (agent.conversation.runId && !agent.companionChecking)) return "failed";
    const controller = new AbortController();
    active.current = controller;
    agent.prepareCompanionMessage();
    setNotice("");
    setJob({ question });
    let complete = false;
    try {
      const result = await action(doc, controller.signal);
      complete = !controller.signal.aborted && (!result || result === "completed");
      return controller.signal.aborted ? "stopped" : result ?? "completed";
    } catch (error) {
      if (controller.signal.aborted) return "stopped";
      setNotice(errorMessage(error));
      return "failed";
    } finally {
      if (active.current === controller) {
        active.current = null;
        setInterrupted(!complete);
        setJob(undefined);
      }
    }
  }

  async function persist(doc: ReportDocument, signal: AbortSignal, result: Pending, original?: History): Promise<Outcome> {
    const { profile, editor, noteId } = doc;
    const { question, entry, documentId } = result;
    try {
      const book = original ?? await history(profile.token, noteId);
      signal.throwIfAborted();
      if (book.documentId !== documentId) throw new Error("The original document has changed.");
      const saved = book.entries.some(e => e.id === entry.id) ? book : await history(profile.token, noteId, book, entry);
      signal.throwIfAborted();
      setEntries(saved.entries);
      await agent.recordResearch(noteId, question, summary(entry), entry.id);
      signal.throwIfAborted();
      setSavedId(entry.id);
      setPending(undefined);
    } catch (error) {
      signal.throwIfAborted();
      setPending(result);
      setNotice("Couldn’t save the report. " + errorMessage(error));
      return "unsaved";
    }
    // The writer may have kept typing during the run. The result is readable,
    // but a queued instruction must not apply a stale finding automatically.
    if (editor.isDestroyed || editor.storage.scratchDocument.session !== session) return "stopped";
    try {
      await validateReport(doc, entry);
    } catch (error) {
      signal.throwIfAborted();
      setNotice(errorMessage(error));
      return "needsReview";
    }
    return entry.intent === "research" && !findings(entry).length ? "needsReview" : "completed";
  }

  function run(request: Request) {
    const { question, parent, references = [] } = request;
    return perform(question, async (doc, signal) => {
      const { editor, profile, noteId } = doc;
      if (pending) throw new Error("Save or dismiss the previous report first.");
      const draft = editor.state.doc;
      if (parent) await validateReport(doc, parent);
      signal.throwIfAborted();
      const intent = reportIntent(question, request) ?? "research";
      const [book, noteHash, assignment] = await Promise.all([
        history(profile.token, noteId), fingerprint(serializeDocument(editor)),
        prepareReport(doc, question, intent, request, references, agent.model, agent.webAccess),
      ]);
      signal.throwIfAborted();
      if (draft !== editor.state.doc) throw new Error("The draft changed while attaching sources. Try again.");
      if (parent && !book.entries.some(row => row.id === parent.id)) throw new Error("The original report is unavailable.");
      if (parent?.intent === "defend" && !parent.report.map && !parent.report.claims.length) {
        assignment.reviewOf = book.entries.find(item => item.id === parent.parentId);
      }
      assignment.localLens = agent.lensModelStatus?.installed;
      const entry = await investigateQuestion(assignment, noteHash, profile, agent.investigate, signal,
        (progress, checked) => { if (!signal.aborted) setJob({ question, assignment, progress, checked }); }, true);
      signal.throwIfAborted();
      if (editor.isDestroyed || editor.storage.scratchDocument.session !== session) return "stopped";
      return persist(doc, signal, { question, entry, documentId: book.documentId }, book);
    });
  }

  function submit(question: string, references: ReferenceToken[], options: ReportOptions = {}): Promise<Outcome> | null {
    const previousReply = last?.type === "text" && !!last.researchId;
    const refersToIdea = previousReply && latest && latest.intent !== "research" && !references.length &&
      !options.includeDraft && !options.picked?.length && !options.intent && (
        /^(?:(?:please|can you|could you)\s+)*(?:challenge|verify|connect|revisit|defend|develop|explore) (?:this|the|that) (?:idea|proposal|design|plan|argument|hypothesis)[.?! ]*$/i.test(question.trim()) ||
        (latest.intent === "defend" && !latest.report.map && !latest.report.claims.length && /^(?:answer|my answer)[:, ]/i.test(question.trim()))
      );
    const follow = lastId && (refersToIdea || continueResearch(question) || /^(?:keep looking|keep researching|continue (?:the )?research)\b/i.test(question.trim()) ||
      (previousReply && /^(?:check again\b|recheck\b|correction[:,])/i.test(question.trim())));
    const number = lastId && !references.length && !options.picked?.length ? passageNumber(question) : undefined;
    if (number !== undefined) {
      return perform(question, async (doc, signal) => {
        if (!latest) throw new Error("Open the report to check this passage.");
        await validateReport(doc, latest);
        signal.throwIfAborted();
        const ref = passages(latest).find(r => r.number === number);
        if (!ref) throw new Error("There’s no checked passage for that source.");
        await agent.recordResearch(doc.noteId, question, ref.quotes.map(q => "“" + q.replace(/\s+/g, " ") + "”").join("\n\n"), latest.id);
      });
    }
    if (!follow && !reportIntent(question, options)) return null;
    if (follow && !latest) {
      setNotice("Open the report before continuing this search.");
      return Promise.resolve("failed");
    }
    return run({ ...options, question, references, parent: options.parent ?? (follow ? latest : undefined) });
  }

  function applyReport(entry: IdeaEntry, markdown: string, handoff?: (text: string) => void) {
    return perform(handoff ? "Preparing draft" : "Adding findings", async (doc, signal) => {
      await validateReport(doc, entry);
      signal.throwIfAborted();
      if (handoff) handoff(markdown);
      else {
        await appendToNote(doc.editor, markdown);
        signal.throwIfAborted();
        setAddedId(entry.id);
        setNotice("Added to the draft. Undo restores the previous text.");
      }
    });
  }

  function needsReportCheck(question: string) {
    if (!lastId || !/\b(?:replace|add|insert|append|use|apply|rewrite|update|put|edit|change|incorporate|include)\b/i.test(question)) return false;
    return /\b(?:findings?|research|report|sources?|citations?|that result|that evidence|those numbers)\b/i.test(question) ||
      (last?.type === "text" && !!last.researchId &&
        /\b(?:add|insert|append|use|apply|put|incorporate|include|with|from|using|based on) (?:it|this|that|those)\b(?! (?:note|draft|document|sentence|paragraph|heading|title|line|file)\b)/i.test(question));
  }
  async function allowFollowUp() {
    if (!doc) {
      setNotice("Reopen the document before using this report.");
      return false;
    }
    try {
      const entry = latest ?? (await history(doc.profile.token, doc.noteId)).entries.find(row => row.id === lastId);
      if (!entry) throw new Error("Open the report before using its findings.");
      await validateReport(doc, entry);
      return { noWeb: !entry.research?.web };
    } catch (error) {
      setNotice(errorMessage(error));
      return false;
    }
  }

  const disabled = busy || (!!agent.conversation.runId && !agent.companionChecking);
  const progress = job?.progress;
  const idea = job?.assignment && job.assignment.intent !== "research";
  const phase = progress?.stage === "revise" ? "Revising" : progress?.stage === "verify" ? "Verifying passages"
    : idea && progress?.stage === "draft" ? "Developing the idea" : "Checking sources";
  return {
    busy, interrupted, savedId, addedId, phase, submit, run, applyReport, needsReportCheck, allowFollowUp, entries, notice, pending, setNotice,
    stop: () => {
      active.current?.abort();
      setNotice("Research stopped.");
    },
    status: job ? <div className="reply-research" role="status">
      <p>{job.question}</p>
      {idea && progress?.preview && <MarkdownPreview text={ideaLead(progress.preview.markdown)} />}
      {job.checked && findings(job.checked).length > 0 && <p className="whitespace-pre-wrap">{summary(job.checked)}</p>}
      {progress && job.assignment ? <details>
        <summary>{progress.activity === "web_fetch" ? "Opening a source"
          : progress.activity === "research" || progress.activity === "web_search" ? "Searching the web"
          : idea && progress.stage === "draft" ? "Drafting" : labels[progress.stage]}
          {!!progress.sources?.length && " · " + progress.sources.length + (progress.sources.length === 1 ? " source" : " sources")}
          {progress.workers && " · " + progress.workers.filter(w => w.status === "ready").length + "/" + progress.workers.length + " workers"}
        </summary>
        <ResearchRun progress={progress} route={job.assignment.route} models={agent.models} sources={job.assignment.sources} />
      </details> : <span>Checking sources</span>}
    </div> : pending ? <div className="reply-research" role="status">
      <p className="whitespace-pre-wrap">{summary(pending.entry)}</p>
      <p>{notice}</p>
      <div>
        <button onClick={() => open(pending.entry.id)}>Open report</button>
        <button onClick={() => void perform("Saving report", (doc, signal) => persist(doc, signal, pending))}>Retry save</button>
        <button onClick={() => { setPending(undefined); setNotice(""); }}>Dismiss</button>
      </div>
    </div> : notice && <p className="reply-research" role="status">{notice}</p>,
    view(id: string, text: string, messageId: string) {
      const entry = entries.find(e => e.id === id);
      if (!entry || !doc) return <div className="agent-panel-markdown whitespace-pre-wrap">{text}</div>;
      const sources = passages(entry);
      // Render saved findings as plain text. Only citation numbers belonging
      // to this report can become controls, even if a passage contains markup.
      const sourceId = (n: number) => "passage-" + messageId + "-" + n;
      const answer = text === summary(entry);
      // Never append text hidden behind a truncated preview or a source reply.
      const proposal = answer && entry.intent === "develop" && text === proposalBody(entry.report.markdown);
      const parts = answer ? text.split(/(\[\d+\])/g) : [text];
      return <>
        {entry.intent !== "research" && answer ? <MarkdownPreview text={text} />
          : <div className="agent-panel-markdown whitespace-pre-wrap">{parts.map((part, i) => {
          const match = i % 2 ? sources.find(s => part === "[" + s.number + "]") : undefined;
          if (!match) return part;
          return <button className="agent-panel-link" key={i} aria-label={"Show passage from " + match.source.title}
            aria-controls={sourceId(match.number)} onClick={() => {
              const detail = document.getElementById(sourceId(match.number));
              if (detail instanceof HTMLDetailsElement) {
                detail.open = true;
                detail.scrollIntoView?.({ block: "nearest" });
              }
            }}>{part}</button>;
        })}</div>}
        <div className="reply-research">
          {sources.map(({ source, quotes, number }) => <details key={source.id} id={sourceId(number)}>
            <summary>[{number}] {source.title}</summary>
            {quotes.map(q => <blockquote key={q}>{q}</blockquote>)}
          </details>)}
          {!!entry.report.gaps.length && <details>
            <summary>Still open · {entry.report.gaps.length}</summary>
            {entry.report.gaps.map((g, i) => <p key={i}>{g}</p>)}
          </details>}
          <div>
            <button disabled={disabled} onClick={() => { setNotice(""); open(id); }}>Open report</button>
            {entry.intent === "research" && <button disabled={disabled} onClick={() => void run({ question: "Keep looking", parent: entry })}>Keep looking</button>}
            {proposal ? <button disabled={disabled || addedId === id} onClick={() => void applyReport(entry, text)}>Insert proposal</button>
              : answer && !!sources.length && <button disabled={disabled || addedId === id}
                onClick={() => void applyReport(entry, findings(entry).map(f => f.markdown).join("\n\n"))}>Add findings</button>}
          </div>
        </div>
      </>;
    },
  };
}
