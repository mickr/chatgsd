import { useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import { blocksInDoc, headingsInDoc, type DocLensBlock } from "../../lib/agent/lens/docBlocks";
import {
  cachedRoleMarks,
  hasCachedRoles,
  labelRoles,
  roleEligibility,
  type RoleEligibility,
} from "../../lib/agent/lens/roles";
import type { LensMark } from "../../lib/agent/lens/types";
import type { PositionedMark } from "./ReadingLens";

const ROLES_IDLE_MS = 5000;

export interface UseLensRolesOptions {
  editor: Editor;
  noteId: string;
  canLabel: boolean;
  noteMatches: (editor: Editor, noteId: string) => boolean;
  positionMarks: (blocks: readonly DocLensBlock[], marks: readonly LensMark[]) => PositionedMark[];
  /**
   * Takes the lens's role marks, before the writer's verdicts, positioned in
   * the current doc: a new pass's, or none when the note has no role results.
   */
  onLensRoles: (roles: PositionedMark[]) => void;
}

export interface UseLensRolesResult {
  eligibility: RoleEligibility;
  error: string | null;
  /** Which roles result is drawn, a new number for each; null when the note has none. */
  pass: number | null;
}

/**
 * Schedules whole-note role detection: once when the lens turns on for a note,
 * and again 5000 ms after the last document change. Never runs on scroll.
 * Between passes the reading-lens plugin carries the lens's roles through edits.
 */
export function useLensRoles({
  editor,
  noteId,
  canLabel,
  noteMatches,
  positionMarks,
  onLensRoles,
}: UseLensRolesOptions): UseLensRolesResult {
  const [eligibility, setEligibility] = useState<RoleEligibility>("ok");
  const [error, setError] = useState<string | null>(null);
  const [pass, setPass] = useState<number | null>(null);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const loadedForNoteRef = useRef<string | null>(null);
  const passesRef = useRef(0);

  const callbacksRef = useRef({ noteMatches, positionMarks, onLensRoles });
  callbacksRef.current = { noteMatches, positionMarks, onLensRoles };

  useEffect(() => {
    const cancelPending = () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
    };

    const draw = (marks: PositionedMark[]) => {
      passesRef.current += 1;
      setPass(passesRef.current);
      callbacksRef.current.onLensRoles(marks);
    };

    const runRoles = () => {
      cancelPending();
      if (!canLabel || editor.isDestroyed || !callbacksRef.current.noteMatches(editor, noteId)) {
        return;
      }

      const doc = editor.state.doc;
      const blocks = blocksInDoc(doc);
      const headings = headingsInDoc(doc, blocks);
      const nextEligibility = roleEligibility(blocks);
      setEligibility(nextEligibility);
      loadedForNoteRef.current = noteId;

      if (nextEligibility !== "ok") {
        setError(null);
        setPass(null);
        callbacksRef.current.onLensRoles([]);
        return;
      }

      if (hasCachedRoles(blocks, headings)) {
        setError(null);
        draw(callbacksRef.current.positionMarks(blocks, cachedRoleMarks(blocks, headings)));
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      let reportedError: string | null = null;

      void labelRoles(blocks, {
        headings,
        signal: controller.signal,
        onError: (message) => {
          reportedError = message;
        },
      }).then((marks) => {
        if (controller.signal.aborted || editor.isDestroyed || editor.state.doc !== doc) return;
        if (abortRef.current === controller) abortRef.current = null;
        if (reportedError !== null) {
          setError(reportedError);
          return;
        }
        setError(null);
        draw(callbacksRef.current.positionMarks(blocks, marks));
      });
    };

    cancelPending();
    loadedForNoteRef.current = null;
    setError(null);
    setPass(null);

    if (!canLabel) {
      setEligibility("ok");
      callbacksRef.current.onLensRoles([]);
      return;
    }

    if (!editor.isDestroyed && callbacksRef.current.noteMatches(editor, noteId)) {
      runRoles();
    }

    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged) return;
      cancelPending();

      if (loadedForNoteRef.current !== noteId && callbacksRef.current.noteMatches(editor, noteId)) {
        runRoles();
        return;
      }

      if (loadedForNoteRef.current !== noteId) return;

      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        runRoles();
      }, ROLES_IDLE_MS);
    };

    editor.on("transaction", onTransaction);
    return () => {
      editor.off("transaction", onTransaction);
      cancelPending();
    };
  }, [editor, noteId, canLabel]);

  return { eligibility, error, pass };
}
