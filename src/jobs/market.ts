/**
 * The timed work of the marketplace round. One round every 10 seconds runs every step below, each on
 * its own: one that fails is logged and never holds up the others. Every server copy may run it,
 * because each step takes its rows under a lock and is safe to repeat.
 */
import { log } from "../lib/logger";
import { auctionSweep, cleanAuctions } from "../services/auctions";
import { applyBans, cleanBans } from "../services/bans";
import { auctionPostTurn } from "../services/channels";
import { groupSweep } from "../services/groups";
import { savedSweep } from "../services/saved";
import { cleanDeals, tellStarted } from "../services/deals";
import { cleanEarn, earnSweep } from "../services/earn";
import { cleanIds } from "../services/id-check";
import { cleanThings, thingsSweep } from "../services/things";
import { cleanPosts } from "../services/posts";

type Step = { name: string; run: (stop: () => boolean) => Promise<unknown> };

const STEPS: Step[] = [
  { name: "bans", run: () => applyBans() },
  { name: "auctions", run: () => auctionSweep() },
  { name: "auction posts", run: () => auctionPostTurn() },
  { name: "groups", run: () => groupSweep() },
  { name: "saved", run: () => savedSweep() },
  { name: "deals", run: () => tellStarted() },
  { name: "earn", run: () => earnSweep() },
  { name: "things", run: thingsSweep },
];

export async function marketSweep(stop: () => boolean = () => false): Promise<void> {
  for (const step of STEPS) {
    if (stop()) return;
    try {
      await step.run(stop);
    } catch (err) {
      log.warn("market step failed", { step: step.name, err });
    }
  }
}

/** Once an hour, with the other housekeeping (cleanup.ts). */
export async function cleanMarket(): Promise<void> {
  await cleanBans();
  await cleanAuctions();
  await cleanDeals();
  await cleanEarn();
  await cleanIds();
  await cleanThings();
  await cleanPosts();
}
