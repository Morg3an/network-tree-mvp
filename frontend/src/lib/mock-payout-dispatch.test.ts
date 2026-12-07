import { beforeEach, describe, expect, it } from "vitest";
import { mockStore } from "./mock-data-engine";

// Mock mode must gate, send and resolve IntaSend attempts like
// dispatch_payout / resolve_payout_attempt and the request attempt guard
// (migration 20261119000000). The mock has no worker: a dispatch is
// "answered" at once the way the sandbox answers (TS100, no account name).
const ADMIN1 = "a1111111-1111-4111-a111-111111111111";
const ADMIN2 = "a2222222-2222-4222-a222-222222222222";
const PARTNER = "a3333333-3333-4333-a333-333333333333";

function approvedRequest(): string {
  const req = mockStore.requestRedemption(1000, null, PARTNER) as {
    request_id: string;
  };
  mockStore.processRedemptionRequest(
    req.request_id,
    "processing",
    null,
    null,
    ADMIN1,
  );
  return req.request_id;
}

const attemptsOf = (requestId: string) =>
  mockStore.payoutAttempts.filter((a) => a.request_id === requestId);

beforeEach(() => mockStore.reset());

describe("mock dispatch_payout", () => {
  it("sends an approved M-Pesa request once and leaves it for Resolve", () => {
    const id = approvedRequest();
    const result = mockStore.dispatchPayout(id, null, ADMIN2);
    expect(result).toMatchObject({
      status: "queued",
      channel: "MPESA-B2C",
      attempt_no: 1,
    });
    const [attempt] = attemptsOf(id);
    expect(attempt).toMatchObject({
      status: "succeeded",
      name_check: "unverified",
      settled_at: null,
      idempotency_key: `nt-${id}-1`,
    });
    expect(() => mockStore.dispatchPayout(id, null, ADMIN2)).toThrow(
      "This request already has an IntaSend attempt (succeeded). Resolve it before sending again.",
    );
  });

  it("refuses a pending request, a bank code on M-Pesa, and a non-admin", () => {
    const req = mockStore.requestRedemption(1000, null, PARTNER) as {
      request_id: string;
    };
    expect(() =>
      mockStore.dispatchPayout(req.request_id, null, ADMIN1),
    ).toThrow(
      "Only an approved (processing) request can be sent; this one is pending",
    );
    mockStore.processRedemptionRequest(
      req.request_id,
      "processing",
      null,
      null,
      ADMIN1,
    );
    expect(() =>
      mockStore.dispatchPayout(req.request_id, "68", ADMIN1),
    ).toThrow("An M-Pesa payout takes no bank code");
    expect(() =>
      mockStore.dispatchPayout(req.request_id, null, PARTNER),
    ).toThrow(/only administrators/);
    expect(attemptsOf(req.request_id)).toHaveLength(0);
  });

  it("blocks a manual reject or paid while an attempt is live", () => {
    const id = approvedRequest();
    mockStore.dispatchPayout(id, null, ADMIN2);
    expect(() =>
      mockStore.processRedemptionRequest(id, "rejected", "x", null, ADMIN1),
    ).toThrow(
      "This payout was sent through IntaSend (attempt 1, succeeded). Resolve the attempt before rejecting the request.",
    );
    expect(() =>
      mockStore.processRedemptionRequest(id, "paid", null, "QWERTY123", ADMIN1),
    ).toThrow(
      "This payout was sent through IntaSend. Record it with Resolve on its attempt.",
    );
  });
});

describe("mock resolve_payout_attempt", () => {
  it("records paid with the IS-<transaction> default and writes the tax record", () => {
    const id = approvedRequest();
    mockStore.dispatchPayout(id, null, ADMIN2);
    const [attempt] = attemptsOf(id);
    expect(() =>
      mockStore.resolvePayoutAttempt(
        attempt!.id,
        "paid",
        null,
        "short",
        ADMIN1,
      ),
    ).toThrow("Write a note of 10 to 1000 characters on what you checked");
    const result = mockStore.resolvePayoutAttempt(
      attempt!.id,
      "paid",
      null,
      "Checked the IntaSend dashboard: delivered",
      ADMIN1,
    );
    const ref = `IS-${attempt!.transaction_id!.toUpperCase()}`;
    expect(result).toMatchObject({
      attempt_status: "succeeded",
      request_status: "paid",
      payment_reference: ref,
    });
    const req = mockStore.redemptions.find((r) => r.id === id)!;
    expect(req).toMatchObject({ status: "paid", payment_reference: ref });
    expect(
      mockStore.payoutTaxRecords.filter((t) => t.request_id === id),
    ).toEqual([
      expect.objectContaining({
        payment_reference: ref,
        paid_by: req.decided_by,
      }),
    ]);
    expect(() =>
      mockStore.resolvePayoutAttempt(
        attempt!.id,
        "paid",
        null,
        "Checked the IntaSend dashboard again",
        ADMIN1,
      ),
    ).toThrow(/this one is succeeded and settled/);
  });

  it("a succeeded attempt cannot be marked failed; a member cannot resolve", () => {
    const id = approvedRequest();
    mockStore.dispatchPayout(id, null, ADMIN2);
    const [attempt] = attemptsOf(id);
    expect(() =>
      mockStore.resolvePayoutAttempt(
        attempt!.id,
        "failed",
        null,
        "Nothing arrived at the member",
        ADMIN1,
      ),
    ).toThrow(
      "Only a queued or unknown attempt can be marked failed; this one is succeeded",
    );
    expect(() =>
      mockStore.resolvePayoutAttempt(
        attempt!.id,
        "paid",
        null,
        "Checked the IntaSend dashboard",
        PARTNER,
      ),
    ).toThrow(/only administrators/);
  });
});
