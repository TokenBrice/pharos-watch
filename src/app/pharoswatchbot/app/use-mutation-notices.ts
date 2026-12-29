"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { MiniAppNotice } from "./mutation-feedback";
import type { TelegramWebAppSdk } from "./telegram-sdk";
import type { TelegramMiniAppOperation } from "./types";

/** Grace period during which a removal or bulk edit can be undone from the snackbar. */
const UNDO_WINDOW_MS = 8_000;

type UndoOperation = Extract<TelegramMiniAppOperation, { kind: "undo-bulk-watchlist" }>;

export function useMutationNotices(
  webApp: TelegramWebAppSdk | null,
  stateRevision: string | null | undefined,
  isMutating: boolean,
) {
  const [notice, setNotice] = useState<MiniAppNotice | null>(null);
  const undoOperationRef = useRef<UndoOperation | null>(null);
  const undoRevisionRef = useRef<string | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noticeIdRef = useRef(0);
  const prevStateRevisionRef = useRef(stateRevision ?? null);

  const clearUndo = useCallback(() => {
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    undoOperationRef.current = null;
    undoRevisionRef.current = null;
    setNotice((current) => (current?.undoLabel ? { ...current, undoLabel: undefined } : current));
  }, []);

  const showNotice = useCallback((
    tone: MiniAppNotice["tone"],
    text: string,
    options?: { undo?: UndoOperation; undoRevision?: string; refreshAction?: boolean },
  ) => {
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    undoTimerRef.current = null;
    const undo = options?.undo ?? null;
    undoOperationRef.current = undo;
    undoRevisionRef.current = undo ? (options?.undoRevision ?? null) : null;
    noticeIdRef.current += 1;
    setNotice({
      id: noticeIdRef.current,
      tone,
      text,
      ...(undo ? { undoLabel: "Undo" } : {}),
      ...(options?.refreshAction ? { refreshAction: true } : {}),
    });
    if (undo) {
      undoTimerRef.current = setTimeout(() => {
        undoTimerRef.current = null;
        undoOperationRef.current = null;
        undoRevisionRef.current = null;
        setNotice((current) => (current?.undoLabel ? { ...current, undoLabel: undefined } : current));
      }, UNDO_WINDOW_MS);
    }
  }, []);

  const dismissNotice = useCallback(() => {
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    undoTimerRef.current = null;
    undoOperationRef.current = null;
    undoRevisionRef.current = null;
    setNotice(null);
  }, []);

  const showError = useCallback((text: string) => {
    showNotice("error", text);
    webApp?.HapticFeedback?.notificationOccurred?.("error");
  }, [showNotice, webApp]);

  // Clear armed Undo once idle if an external refresh changed the snapshot revision.
  useEffect(() => {
    const prev = prevStateRevisionRef.current;
    const next = stateRevision ?? null;
    prevStateRevisionRef.current = next;
    if (
      !isMutating
      && prev !== next
      && undoOperationRef.current
      && undoRevisionRef.current != null
      && next != null
      && next !== undoRevisionRef.current
    ) {
      clearUndo();
    }
  }, [clearUndo, isMutating, stateRevision]);

  useEffect(() => () => {
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
  }, []);

  const readUndo = useCallback((revision: string | null) => {
    if (undoRevisionRef.current != null && revision != null && revision !== undoRevisionRef.current) {
      clearUndo();
      return null;
    }
    return undoOperationRef.current;
  }, [clearUndo]);

  return { notice, clearUndo, showNotice, dismissNotice, showError, readUndo };
}
