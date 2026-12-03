import { describe, expect, it } from "vitest";
import {
  FeedbackWireFieldsSchema,
} from "@shared/types/feedback";
import { resolveFeedbackClientIp } from "../feedback/request";
import { FeedbackBodySchema } from "../feedback/types";

const BROWSER_PAYLOAD = {
  type: "data-correction",
  description: "The current reserve source is stale on the stablecoin detail page.",
  expectedValue: "The issuer report dated yesterday.",
  stablecoinId: "usdc-circle",
  stablecoinName: "USD Coin",
  pageUrl: "/stablecoin/usdc-circle?tab=overview#reserves",
  pegValue: "$1.0000",
  contactHandle: "@pharos_user",
  website: "",
};

describe("feedback wire contract", () => {
  it("keeps Worker-only guards narrower than the shared wire fields", () => {
    const workerOnlyRejections = [
      { title: "x".repeat(101) },
      { expectedValue: "x".repeat(501) },
      { stablecoinId: "x".repeat(101) },
      { stablecoinName: "x".repeat(101) },
      { pageUrl: "https://evil.example/feedback" },
      { pageUrl: `/${"x".repeat(300)}` },
      { pegValue: "x".repeat(101) },
      { contactHandle: "x".repeat(101) },
      { website: "x".repeat(301) },
      { acceptedTerms: false },
    ];

    for (const override of workerOnlyRejections) {
      expect(FeedbackWireFieldsSchema.safeParse({ ...BROWSER_PAYLOAD, ...override }).success).toBe(true);
      expect(FeedbackBodySchema.safeParse({ ...BROWSER_PAYLOAD, ...override }).success).toBe(false);
    }

    const sharedRejections = [
      { type: "spam" },
      { description: "short" },
      { description: "x".repeat(2001) },
    ];

    for (const override of sharedRejections) {
      expect(FeedbackWireFieldsSchema.safeParse({ ...BROWSER_PAYLOAD, ...override }).success).toBe(false);
      expect(FeedbackBodySchema.safeParse({ ...BROWSER_PAYLOAD, ...override }).success).toBe(false);
    }
  });

});

// Regression guard for audit Q-307: the rate-limit client IP must come ONLY from the
// edge-injected CF-Connecting-IP, never the client-controlled X-Forwarded-For header.
// If trusted, an attacker could rotate X-Forwarded-For to evade the IP-scoped bucket.
// When CF-Connecting-IP is absent, every request must collapse to one fixed sentinel.

const make = (headers: Record<string, string>) => new Request("https://pharos.watch/", { headers });

describe("feedback resolveFeedbackClientIp", () => {
  it("ignores X-Forwarded-For and collapses to the 'unknown' sentinel when CF-Connecting-IP is absent", () => {
    expect(resolveFeedbackClientIp(make({ "X-Forwarded-For": "1.1.1.1" }))).toBe("unknown");
    expect(resolveFeedbackClientIp(make({ "X-Forwarded-For": "2.2.2.2" }))).toBe("unknown");
  });

  it("does not let X-Forwarded-For override a present CF-Connecting-IP", () => {
    expect(resolveFeedbackClientIp(make({ "CF-Connecting-IP": "203.0.113.10", "X-Forwarded-For": "1.1.1.1" }))).toBe("203.0.113.10");
    expect(resolveFeedbackClientIp(make({ "CF-Connecting-IP": "garbage", "X-Forwarded-For": "1.1.1.1" }))).toBe("unknown");
  });
});
