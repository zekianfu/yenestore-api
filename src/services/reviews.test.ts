import { describe, expect, it } from "vitest";
import { canReview, OPEN_AFTER_DAYS, ratingOf, REVIEW_DAYS, reviewFlags, reviewOpenedAt } from "./reviews";

describe("review rules", () => {
  const day = 86_400_000;
  const now = new Date("2026-12-25T12:00:00Z");
  const ago = (days: number) => new Date(now.getTime() - days * day);
  const order = (o: Partial<Parameters<typeof canReview>[0]>) => ({
    status: "delivered" as const,
    deliveredAt: null,
    buyerReceivedAt: null,
    confirmedAt: null,
    cancelledAt: null,
    ...o,
  });

  it("a delivered order can be reviewed for 90 days, once", () => {
    const deliveredAt = ago(REVIEW_DAYS - 1);
    expect(canReview(order({ deliveredAt }), false, now)).toBe(true);
    expect(canReview(order({ deliveredAt }), true, now)).toBe(false);
    expect(canReview(order({ deliveredAt: ago(REVIEW_DAYS) }), false, now)).toBe(false);
  });

  it("an order cancelled before it opened never opens", () => {
    // Never confirmed (the buyer or the 24-hour rule cancelled it).
    expect(canReview(order({ status: "cancelled", cancelledAt: ago(1) }), false, now)).toBe(false);
    // Confirmed, then cancelled inside the 7 days, and the buyer never said they got it.
    const early = order({ status: "cancelled", confirmedAt: ago(20), cancelledAt: ago(18) });
    expect(canReview(early, false, now)).toBe(false);
    expect(canReview(order({ status: "delivered", deliveredAt: null }), false, now)).toBe(false);
  });

  it("a cancel after the review opened doesn't close it: no cancelling away a bad review", () => {
    // The buyer said they got it, then the shop cancelled.
    const told = order({
      status: "cancelled",
      confirmedAt: ago(3),
      buyerReceivedAt: ago(2),
      cancelledAt: ago(1),
    });
    expect(reviewOpenedAt(told, now)).toEqual(ago(2));
    expect(canReview(told, false, now)).toBe(true);
    // The shop cancelled 8 days after confirming: it opened on day 7.
    const late = order({ status: "cancelled", confirmedAt: ago(9), cancelledAt: ago(1) });
    expect(reviewOpenedAt(late, now)).toEqual(ago(2));
    expect(canReview(late, false, now)).toBe(true);
  });

  it("the 90 days start at the earliest moment: a later delivery doesn't start them again", () => {
    // The buyer said they got it 120 days ago; the shop marks it delivered today.
    const o = order({
      status: "delivered",
      confirmedAt: ago(121),
      buyerReceivedAt: ago(120),
      deliveredAt: now,
    });
    expect(reviewOpenedAt(o, now)).toEqual(ago(120));
    expect(canReview(o, false, now)).toBe(false);
    // Delivered 100 days after confirming: the 7-day rule had opened it long before.
    const slow = order({ status: "delivered", confirmedAt: ago(100), deliveredAt: ago(1) });
    expect(reviewOpenedAt(slow, now)).toEqual(ago(100 - OPEN_AFTER_DAYS));
    expect(canReview(slow, false, now)).toBe(false);
    // A normal delivery within the 7 days opens on delivery.
    const quick = order({ status: "delivered", confirmedAt: ago(3), deliveredAt: ago(2) });
    expect(reviewOpenedAt(quick, now)).toEqual(ago(2));
  });

  it("opens when the buyer says they got it, before the shop marks it delivered (R8)", () => {
    const o = order({ status: "out_for_delivery", confirmedAt: ago(1), buyerReceivedAt: ago(0.5) });
    expect(reviewOpenedAt(o, now)).toEqual(ago(0.5));
    expect(canReview(o, false, now)).toBe(true);
  });

  it("opens 7 days after the shop confirmed an order it never finished (R8)", () => {
    for (const status of ["confirmed", "out_for_delivery", "ready_for_pickup"] as const) {
      expect(canReview(order({ status, confirmedAt: ago(OPEN_AFTER_DAYS - 0.1) }), false, now)).toBe(false);
      expect(canReview(order({ status, confirmedAt: ago(OPEN_AFTER_DAYS) }), false, now)).toBe(true);
    }
    // A new (never confirmed) order doesn't open by waiting.
    expect(canReview(order({ status: "new", confirmedAt: null }), false, now)).toBe(false);
    // The 90 days count from when it opened.
    const late = order({ status: "confirmed", confirmedAt: ago(OPEN_AFTER_DAYS + REVIEW_DAYS) });
    expect(canReview(late, false, now)).toBe(false);
  });

  it("the average has one decimal, and no reviews means no average", () => {
    expect(ratingOf({ ratingCount: 3, ratingTotal: 14 })).toEqual({ count: 3, average: 4.7 });
    expect(ratingOf({ ratingCount: 0, ratingTotal: 0 })).toEqual({ count: 0, average: null });
  });
});

describe("hints of fake reviews, for staff (R8)", () => {
  const t = new Date("2026-12-25T12:00:00Z");
  const h = (hours: number) => new Date(t.getTime() + hours * 3_600_000);
  const base = {
    review: { createdAt: t },
    reviewer: { joinedAt: h(-24 * 30) },
    order: { phone: "+251911000001", deliveredAt: h(-30), status: "delivered" },
  };

  it("a normal review has no hints", () => {
    expect(reviewFlags(base.review, base.reviewer, base.order, [t], new Set(["+251922000000"]))).toEqual([]);
  });

  it("names each hint", () => {
    expect(reviewFlags(base.review, { joinedAt: h(-20) }, base.order, [t], new Set())).toEqual([
      "new_account",
    ]);
    expect(reviewFlags(base.review, base.reviewer, base.order, [h(-23), t, h(20)], new Set())).toEqual([
      "many_at_once",
    ]);
    expect(reviewFlags(base.review, base.reviewer, base.order, [h(-30), t, h(30)], new Set())).toEqual([]);
    expect(reviewFlags(base.review, base.reviewer, base.order, [t], new Set(["+251911000001"]))).toEqual([
      "team_phone",
    ]);
    expect(
      reviewFlags(base.review, base.reviewer, { ...base.order, deliveredAt: null }, [t], new Set()),
    ).toEqual(["before_delivery"]);
    expect(
      reviewFlags(base.review, base.reviewer, { ...base.order, deliveredAt: h(2) }, [t], new Set()),
    ).toEqual(["before_delivery"]);
    expect(
      reviewFlags(base.review, base.reviewer, { ...base.order, status: "cancelled" }, [t], new Set()),
    ).toEqual(["order_cancelled"]);
  });
});
