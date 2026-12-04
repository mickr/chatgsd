import { useEffect, useRef, useState, type MutableRefObject } from "react";
import type { Editor } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import { blocksInDoc, type DocLensBlock } from "../../lib/agent/lens/docBlocks";
import {
  cachedRoleMarks,
  hasCachedRoles,
  labelRoles,
  roleEligibility,
  type RoleEligibility,
} from "../../lib/agent/lens/roles";
import type { LensMark } from "../../lib/agent/lens/types";
import { readingLensRoleMarks, type PositionedMark } from "./ReadingLens";

const ROLES_IDLE_MS = 5000;

export interface UseLensRolesOptions {
  editor: Editor;
  noteId: string;
  canLabel: boolean;
  rolesRef: MutableRefObject<PositionedMark[]>;
  noteMatches: (editor: Editor, noteId: string) => boolean;
  positionMarks: (blocks: readonly DocLensBlock[], marks: readonly LensMark[]) => PositionedMark[];
  onRolesUpdated: () => void;
  onSurvivingRolesDropped: () => void;
}

export interface UseLensRolesResult {
  eligibility: RoleEligibility;
  error: string | null;
}

/**
 * Schedules whole-note role detection: once when the lens turns on for a note,
 * and again 5000 ms after the last document change. Never runs on scroll.
 * Preserves plugin-mapped role marks while the writer edits other sentences,
 * dropping marks whose sentence was edited until the next pass arrives.
 */
export function useLensRoles({
  editor,
  noteId,
  canLabel,
  rolesRef,
  noteMatches,
  positionMarks,
  onRolesUpdated,
  onSurvivingRolesDropped,
}: UseLensRolesOptions): UseLensRolesResult {
  const [eligibility, setEligibility] = useState<RoleEligibility>("ok");
  const [error, setError] = useState<string | null>(null);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const loadedForNoteRef = useRef<string | null>(null);

  const callbacksRef = useRef({
    noteMatches,
    positionMarks,
    onRolesUpdated,
    onSurvivingRolesDropped,
  });
  callbacksRef.current = {
    noteMatches,
    positionMarks,
    onRolesUpdated,
    onSurvivingRolesDropped,
  };

  useEffect(() => {
    const cancelPending = () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
    };

    const runRoles = () => {
      cancelPending();
      if (!canLabel || editor.isDestroyed || !callbacksRef.current.noteMatches(editor, noteId)) {
        return;
      }

      const doc = editor.state.doc;
      const blocks = blocksInDoc(doc);
      const nextEligibility = roleEligibility(blocks);
      setEligibility(nextEligibility);
      loadedForNoteRef.current = noteId;

      if (nextEligibility !== "ok") {
        setError(null);
        if (rolesRef.current.length > 0) {
          rolesRef.current = [];
          callbacksRef.current.onRolesUpdated();
        }
        return;
      }

      if (hasCachedRoles(blocks)) {
        setError(null);
        rolesRef.current = callbacksRef.current.positionMarks(blocks, cachedRoleMarks(blocks));
        callbacksRef.current.onRolesUpdated();
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      let reportedError: string | null = null;

      void labelRoles(blocks, {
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
        rolesRef.current = callbacksRef.current.positionMarks(blocks, marks);
        callbacksRef.current.onRolesUpdated();
      });
    };

    cancelPending();
    loadedForNoteRef.current = null;
    setError(null);

    if (!canLabel) {
      setEligibility("ok");
      rolesRef.current = [];
      callbacksRef.current.onRolesUpdated();
      return;
    }

    rolesRef.current = [];
    if (!editor.isDestroyed && callbacksRef.current.noteMatches(editor, noteId)) {
      runRoles();
    }

    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged) return;
      cancelPending();

      if (loadedForNoteRef.current !== noteId && callbacksRef.current.noteMatches(editor, noteId)) {
        rolesRef.current = [];
        runRoles();
        return;
      }

      if (loadedForNoteRef.current !== noteId) return;

      const prevCount = rolesRef.current.length;
      const surviving = readingLensRoleMarks(editor.state);
      rolesRef.current = surviving;
      if (surviving.length !== prevCount) {
        callbacksRef.current.onSurvivingRolesDropped();
      }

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
  }, [editor, noteId, canLabel, rolesRef]);

  return { eligibility, error };
}
