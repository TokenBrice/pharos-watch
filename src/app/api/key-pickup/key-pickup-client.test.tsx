// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { cleanupFrontendTest } from "@/test-utils/frontend";
import { afterEach, expect, it, vi } from "vitest";
import { KeyPickupClient } from "./key-pickup-client";

afterEach(cleanupFrontendTest);

it("submits only the code, handles throttling and unknown outcomes, and reveals a successful pickup", async () => {
  const code = "1234-5678-9ABC-DEFG";
  const token = "ph_live_aaaaaaaaaaaaaaaa_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ reason: "rate_limited" }, { status: 429, headers: { "Retry-After": "25" } }))
    .mockResolvedValueOnce(Response.json({ reason: "pickup_outcome_unknown" }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({
      status: "issued", token,
      key: {
        keyPrefix: "aaaaaaaaaaaaaaaa", maskedToken: "ph_live_aaaaaaaaaaaaaaaa_********", name: "Research",
        tier: "standard", plan: "free_partner", rateLimitPerMinute: 60, monthlyRequestQuota: 250_000, expiresAt: null,
      },
    }, { status: 201 }));
  vi.stubGlobal("fetch", fetchMock);
  render(<KeyPickupClient />);
  fireEvent.change(screen.getByRole("textbox", { name: "Pickup code" }), { target: { value: code } });
  const submit = screen.getByRole("button", { name: "Retrieve API key" });
  fireEvent.click(submit);
  expect(await screen.findByText(/try again in 25 seconds/i)).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledWith("/api/key-pickup/redeem", expect.objectContaining({
    method: "POST", cache: "no-store", credentials: "omit", body: JSON.stringify({ code }),
  }));
  fireEvent.click(submit);
  expect(await screen.findByText(/could not confirm whether this pickup completed/i)).toBeTruthy();
  fireEvent.click(submit);
  expect(await screen.findByText(token, { exact: true })).toBeTruthy();
  expect(screen.getByText(/250,000 requests\/month/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "I saved this key" }));
});
