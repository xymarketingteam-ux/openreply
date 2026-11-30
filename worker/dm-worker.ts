import { createDMWorker } from "@/lib/queue/dm-worker";
import { recordWorkerHeartbeat } from "@/lib/ops/worker-health";
import { reconcileComments } from "@/lib/polling/comment-reconciler";
import { attachPendingNextReels } from "@/lib/automation/attach-next-reel";
import os from "node:os";

const worker = createDMWorker();
const startedAt = new Date().toISOString();
const HEARTBEAT_INTERVAL_MS = 30_000;
// Polling safety net for comments that webhooks miss. Runs in the worker because
// it must fire every few minutes and Vercel's free crons only run once a day.
const POLL_INTERVAL_MS = Number(
  process.env.COMMENT_POLL_INTERVAL_MS ?? 5 * 60_000
);

console.log("[DM Worker] Started");

async function heartbeat() {
  try {
    await recordWorkerHeartbeat({
      pid: process.pid,
      hostname: os.hostname(),
      startedAt,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Heartbeat failed:", message);
  }
}

void heartbeat();
const heartbeatTimer = setInterval(() => void heartbeat(), HEARTBEAT_INTERVAL_MS);

// Never enqueue the same comment twice within a minute, however fast we sweep.
const REQUEUE_AFTER_MS = 60_000;
// How long to pause reading when Meta says we are calling too often.
const RATE_LIMIT_PAUSE_MS = 5 * 60_000;
// Looking for a "next reel" does not need to be as fast as comments.
const ATTACH_INTERVAL_MS = 60_000;
let lastAttachAt = 0;
let stopping = false;

async function poll() {
  let nextDelayMs = POLL_INTERVAL_MS;
  try {
    if (Date.now() - lastAttachAt >= ATTACH_INTERVAL_MS) {
      lastAttachAt = Date.now();
      const attached = await attachPendingNextReels();
      if (attached.bound > 0 || attached.failedAccounts > 0) {
        console.log("[DM Worker] Next-reel attachment:", attached);
      }
    }
    const { rateLimited } = await reconcileComments({
      requeueAfterMs: REQUEUE_AFTER_MS,
    });
    if (rateLimited) {
      nextDelayMs = Math.max(nextDelayMs, RATE_LIMIT_PAUSE_MS);
      console.warn("[DM Worker] Meta rate limit hit; pausing comment sweeps");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Comment reconciliation failed:", message);
  }
  // Scheduled after the sweep finishes, so a slow sweep never overlaps the next.
  if (!stopping) pollTimer = setTimeout(() => void poll(), nextDelayMs);
}

// First sweep shortly after boot; each sweep then schedules the next.
let pollTimer = setTimeout(() => void poll(), 10_000);

async function shutdown(signal: string) {
  console.log(`[DM Worker] ${signal} received, closing worker`);
  clearInterval(heartbeatTimer);
  stopping = true;
  clearTimeout(pollTimer);
  await worker.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
