"use client";

import { useCallback, useEffect, useState } from "react";
import type { TelegramMiniAppClientSnapshot } from "./mini-app-api";

function monotonicNowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

interface WriteAuthClockAnchor {
  receivedMonoMs: number;
  receivedWallMs: number;
  remainingMs: number;
}

export function useWriteAuthClock(forgotten: boolean, updateRequired: boolean) {
  const [clockAuthExpired, setClockAuthExpired] = useState(false);
  const [writeAuthAnchor, setWriteAuthAnchor] = useState<WriteAuthClockAnchor | null>(null);

  const resetWriteAuthClock = useCallback(() => {
    setWriteAuthAnchor(null);
    setClockAuthExpired(false);
  }, []);

  const syncWriteAuthClock = useCallback((snapshot: TelegramMiniAppClientSnapshot) => {
    // Track the 5-minute write window from `(mutationAuthExpiresAt - serverNowSec)`
    // using a monotonic clock anchor (null for read-only groups and legacy responses).
    const expiresAt = snapshot.state.viewer.mutationAuthExpiresAt;
    if (snapshot.serverNowSec != null && expiresAt != null) {
      const remainingSec = expiresAt - snapshot.serverNowSec;
      if (remainingSec <= 0) {
        setWriteAuthAnchor(null);
        setClockAuthExpired(true);
      } else {
        setClockAuthExpired(false);
        setWriteAuthAnchor({
          receivedMonoMs: monotonicNowMs(),
          receivedWallMs: Date.now(),
          remainingMs: remainingSec * 1000,
        });
      }
    } else if (expiresAt === null) {
      resetWriteAuthClock();
    }
  }, [resetWriteAuthClock]);

  // Flip cleanly to `authExpired` (`Reopen to edit`) when the server-anchored
  // 5-minute write window elapses, re-evaluating on visibility return with no
  // noisy pre-expiry countdown banner (D1).
  useEffect(() => {
    if (!writeAuthAnchor || clockAuthExpired || forgotten || updateRequired) return undefined;
    let timer: number | undefined;
    const evaluate = () => {
      const monoElapsed = Math.max(0, monotonicNowMs() - writeAuthAnchor.receivedMonoMs);
      const wallElapsed = Math.max(0, Date.now() - writeAuthAnchor.receivedWallMs);
      const remaining = writeAuthAnchor.remainingMs - Math.max(monoElapsed, wallElapsed);
      if (remaining <= 0) {
        setClockAuthExpired(true);
        return;
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(evaluate, Math.min(remaining, 2_147_483_647));
    };
    evaluate();
    const onVisibility = () => {
      if (document.visibilityState === "visible") evaluate();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      window.clearTimeout(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [clockAuthExpired, forgotten, updateRequired, writeAuthAnchor]);

  return { clockAuthExpired, resetWriteAuthClock, syncWriteAuthClock };
}
