"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { clearPendingApiKey } from "@/components/api-access/pending-api-key-recovery";
import { copyText as writeClipboardText } from "@/lib/clipboard";
import { useUnsavedTokenGuard } from "@/hooks/use-unsaved-token-guard";

/** Copy, focus, and unsaved-token handling for the one-time reveal. */
export function useIssuedTokenControls(token: string | null, issuing: boolean) {
  const [copied, setCopied] = useState<"token" | "curl" | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [tokenSecured, setTokenSecured] = useState(false);
  const tokenCodeRef = useRef<HTMLElement | null>(null);
  const copyTokenButtonRef = useRef<HTMLButtonElement | null>(null);

  const copyTimer = useRef<number | undefined>(undefined);
  const copySequence = useRef(0);
  useEffect(() => () => {
    copySequence.current++;
    window.clearTimeout(copyTimer.current);
  }, [token]);

  useEffect(() => {
    if (!token) return;
    copyTokenButtonRef.current?.focus();
  }, [token]);

  const retainIssuedToken = useUnsavedTokenGuard(token, tokenSecured, issuing);

  const copyText = useCallback((kind: "token" | "curl", value: string) => {
    const sequence = ++copySequence.current;
    window.clearTimeout(copyTimer.current);
    void writeClipboardText(value).then((result) => {
      if (sequence !== copySequence.current) return;
      if (!result.ok) {
        setCopied(null);
        setCopyError("Copy failed. Select the text and copy it manually before leaving this page.");
        return;
      }
      setCopied(kind);
      setCopyError(null);
      if (kind === "token") {
        clearPendingApiKey(value);
        setTokenSecured(true);
      }
      copyTimer.current = window.setTimeout(() => setCopied(null), 1800);
    });
  }, []);

  const selectTokenText = useCallback(() => {
    const tokenNode = tokenCodeRef.current;
    const selection = window.getSelection?.();
    if (!tokenNode || !selection) return;
    const range = document.createRange();
    range.selectNodeContents(tokenNode);
    selection.removeAllRanges();
    selection.addRange(range);
    tokenNode.focus();
  }, []);

  const markTokenSaved = useCallback(() => {
    setTokenSecured(true);
    setCopyError(null);
  }, []);

  return {
    copied,
    copyError,
    copyText,
    copyTokenButtonRef,
    markTokenSaved,
    selectTokenText,
    tokenCodeRef,
    tokenSecured,
    retainIssuedToken,
  };
}
