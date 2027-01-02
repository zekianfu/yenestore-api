import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "../db";

/**
 * Every table that points at a person, and what happens to it. A new one fails this test until
 * someone has decided what happens to it when that person deletes their account (account.ts).
 */
const DECIDED: Record<string, string> = {
  "auctions.leader_id": "deletion is refused while leading",
  "auctions.winner_id": "deletion is refused until settled; afterwards the name reads Deleted user",
  "auctions.created_by": "a record of the shop",
  "bans.user_id": "kept without the phone once the ban is over (forgetInBans)",
  "bans.created_by": "a record of staff",
  "bans.lifted_by": "a record of staff",
  "bid_limits.user_id": "deleted (forgetBidder)",
  "deposit_moves.user_id":
    "deletion is refused while money is here; afterwards a record of money without a name",
  "deposit_returns.user_id": "deletion is refused while one waits; afterwards kept without the phone",
  "deposit_returns.decided_by": "a record of staff",
  "bids.user_id": "taken out of running auctions; afterwards the name reads Deleted user",
  "cheat_flags.user_id": "a record of the team",
  "cheat_flags.decided_by": "a record of staff",
  "deal_days.created_by": "a record of staff",
  "deal_items.decided_by": "a record of staff",
  "deal_items.sent_by": "a record of the shop",
  "deal_reminders.user_id": "deleted",
  "earn_links.user_id": "deleted (forgetInEarn)",
  "earn_payouts.said_by": "a record of the shop",
  "earn_payouts.user_id": "the shop's record of what it paid; the name reads Deleted user",
  "earn_people.user_id": "deleted (forgetInEarn)",
  "earn_visits.user_id": "deleted (forgetInEarn)",
  "earnings.user_id": "what is still owed is given up; what was paid stays in the shop's books",
  "group_members.user_id": "leaves open groups; address and phone are cleared when a place is settled",
  "groups.starter_id": "the name reads Deleted user",
  "id_checks.user_id": "deleted with the photo; a declined one stays without the number (forgetId)",
  "id_checks.decided_by": "a record of staff",
  "order_problems.buyer_id": "the words and photos are removed and an open one is closed (forgetProblems)",
  "order_problems.answered_by": "a record of the shop",
  "order_problems.closed_by": "a record of staff",
  "question_threads.buyer_id": "deleted (forgetQuestions)",
  "question_threads.seller_id": "deleted (forgetQuestions)",
  "question_messages.author_id":
    "the person's own threads are deleted; an answer given for a shop is the shop's",
  "saved_items.user_id": "deleted",
  "post_batches.user_id": "deleted with their messages (forgetPoster)",
  "post_items.user_id": "cleared; the item is the shop's (forgetPoster)",
  "strikes.user_id": "kept without the phone once it no longer counts (forgetInBans)",
  "strikes.decided_by": "a record of staff",
  "things.seller_id": "taken off sale, with the words, number and photos removed (forgetThings)",
  "things.decided_by": "a record of staff",
};

/** Decided before this round, in account.ts. */
const BEFORE =
  `ads.created_by ads.decided_by applications.decided_by applications.user_id broadcasts.sent_by buyer_blocks.user_id computer_logins.user_id feature_switches.updated_by interest_events.user_id interest_hides.user_id item_alerts.user_id orders.buyer_id payments.decided_by payments.submitted_by platform_invites.created_by platform_invites.used_by platform_settings.updated_by platform_staff.user_id reports.closed_by reports.reporter_id requests.buyer_user_id reviews.buyer_id reviews.hidden_by reviews.replied_by shop_follows.user_id shop_invites.created_by shop_invites.used_by shop_members.user_id shop_posts.author_id verify_requests.decided_by verify_requests.requested_by`.split(
    /\s+/,
  );

describe("deleting an account", () => {
  it("has a decision for every column that points at a person", async () => {
    const rows = await db.execute<{ col: string }>(sql`
      select c.conrelid::regclass::text || '.' || a.attname as col
      from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
      where c.contype = 'f' and c.confrelid = 'users'::regclass`);
    expect(rows.map((r) => r.col).filter((c) => !DECIDED[c] && !BEFORE.includes(c))).toEqual([]);
  });
});
