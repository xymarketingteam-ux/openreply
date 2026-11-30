/**
 * Comment reconciliation (polling safety net).
 *
 * Instagram webhooks are best-effort and never fire for a large class of
 * comments (collapsed "load more" comments, non-follower / low-signal accounts,
 * anything Instagram filters). Those comments are otherwise invisible: never
 * replied to, never DM'd.
 *
 * This sweep is deliberately narrow. For each active campaign it looks only at
 * that campaign's post, only at recent comments, and acts on a comment ONLY when
 * both are true:
 *   1. the comment matches the campaign keyword, and
 *   2. the account owner has not already replied to it.
 * The reply check reads the comment's actual replies on Instagram, so a comment
 * you (or the tool) already answered is skipped — the poll never re-touches
 * handled comments. Each sweep is capped so it can never flood the comment API
 * (which Instagram rate-limits aggressively, error 368).
 *
 * It runs on an interval in the worker process because Vercel's free crons only
 * fire once a day. Matching and sending reuse the worker's processComment, so
 * rate limiting and logging behave exactly as for webhook-delivered comments.
 *
 * Known limitation, handled not fixed: comments removed by Instagram's Hidden
 * Words / spam filter may not be returned by the Graph API at all. Disable that
 * filter on the account to widen results.
 */

import { MAX_COMMENT_SEND_ATTEMPTS } from "@/lib/queue/comment-delivery";
import { hasLegacyUnconfirmedDelivery } from "@/lib/instagram/delivery-errors";
import { prisma } from "@/lib/db/client";
import { getDMQueue } from "@/lib/queue/client";
import {
  getRecentMediaComments,
  getUserMedia,
  MetaApiError,
  type InstagramComment,
} from "@/lib/instagram/provider";
import {
  createInstagramContext,
  type InstagramContext,
} from "@/lib/instagram/provider";
import { matchKeywords } from "@/lib/utils/keyword-matcher";

// Only consider comments from the last few days — older ones are outside
// Instagram's private-reply window anyway, so a DM to them would just fail.
const LOOKBACK_HOURS = Number(process.env.COMMENT_POLL_LOOKBACK_HOURS ?? 72);
// Hard cap on how many new comments a single campaign can enqueue per sweep, so
// a viral post drains gradually instead of bursting into the comment API.
const MAX_NEW_PER_SWEEP = Number(process.env.COMMENT_POLL_MAX_PER_SWEEP ?? 30);
// Old-comment sweep: comments older than the DM window can no longer get a DM
// (Instagram's private-reply limit is 7 days), so they get the campaign's DM
// text as a public reply instead. Off unless COMMENT_OLD_REPLY_LOOKBACK_DAYS is
// set. It runs less often than the DM sweep, takes only a few comments per run
// and spaces the replies out, because a burst of public replies is what
// Instagram's spam limiter (error 368) reacts to.
function oldSweepConfig() {
  return {
    lookbackDays: Number(process.env.COMMENT_OLD_REPLY_LOOKBACK_DAYS ?? 0),
    intervalMs: Number(
      process.env.COMMENT_OLD_REPLY_INTERVAL_MS ?? 15 * 60_000
    ),
    maxPerSweep: Number(process.env.COMMENT_OLD_REPLY_MAX_PER_SWEEP ?? 10),
    spacingMs: Number(process.env.COMMENT_OLD_REPLY_SPACING_MS ?? 20_000),
  };
}
let lastOldSweepAt = 0;
/** Test hook: let the next reconcileComments() run the old-comment sweep. */
export function resetOldCommentSweepClock(): void {
  lastOldSweepAt = 0;
}
// For "any post" campaigns, how many recent posts to scan.
const RECENT_MEDIA_LIMIT = 10;

interface SweepStat {
  campaign: string;
  keywords: string;
  matched: number;
  alreadyReplied: number;
  enqueued: number;
  errors: string[];
  rateLimited?: boolean;
}

function errMessage(error: unknown): string {
  if (error instanceof MetaApiError)
    return `Meta ${error.code}: ${error.message}`;
  if (error instanceof Error) return error.message;
  return "Unknown error";
}

// Meta codes meaning "you are calling too often": app, user, page, Instagram
// account and custom-rate limits, plus the spam block.
const RATE_LIMIT_CODES = new Set([4, 17, 32, 368, 613, 80002, 80006]);

function isRateLimit(error: unknown): boolean {
  return error instanceof MetaApiError && RATE_LIMIT_CODES.has(error.code);
}

// When each comment was last enqueued. With sweeps only seconds apart, a
// comment whose job is still waiting (or just failed) would otherwise be
// enqueued again on every sweep, burning its few send attempts at once.
const lastEnqueuedAt = new Map<string, number>();

/**
 * One reconciliation pass across every active campaign. Returns whether Meta
 * rate-limited a read, so the caller can slow down.
 */
export async function reconcileComments({
  requeueAfterMs = 0,
}: {
  /** Do not enqueue the same comment again within this long. */
  requeueAfterMs?: number;
} = {}): Promise<{ rateLimited: boolean }> {
  const guardNow = Date.now();
  for (const [key, at] of lastEnqueuedAt) {
    if (guardNow - at >= requeueAfterMs) lastEnqueuedAt.delete(key);
  }
  let rateLimited = false;
  const automations = await prisma.automation.findMany({
    where: { isActive: true },
    select: {
      id: true,
      name: true,
      postId: true,
      postIds: true,
      matchAnyPost: true,
      matchAnyWord: true,
      keywords: true,
      wholeWordMatch: true,
      publicReplyEnabled: true,
      publicReplyMessage: true,
      publicReplyMessages: true,
      workspaceId: true,
      instagramAccount: {
        select: {
          id: true,
          instagramId: true,
          username: true,
          accessToken: true,
          provider: true,
          workspaceId: true,
          zernioAccountId: true,
        },
      },
    },
  });

  const sinceMs = Date.now() - LOOKBACK_HOURS * 60 * 60 * 1000;
  const tokenCache = new Map<string, InstagramContext | null>();

  for (const automation of automations) {
    const stat = await sweepCampaign({
      automation: automation,
      sinceMs: sinceMs,
      tokenCache: tokenCache,
    }).catch(
      (error): SweepStat => ({
        campaign: automation.name,
        keywords: automation.keywords.join(","),
        matched: 0,
        alreadyReplied: 0,
        enqueued: 0,
        errors: [errMessage(error)],
      })
    );
    rateLimited ||= stat.rateLimited ?? false;
    await recordSweep(automation.workspaceId, stat);
  }

  const old = oldSweepConfig();
  if (old.lookbackDays <= 0) return { rateLimited };
  const now = Date.now();
  if (now - lastOldSweepAt < old.intervalMs) return { rateLimited };
  lastOldSweepAt = now;
  const oldSinceMs = now - old.lookbackDays * 24 * 60 * 60 * 1000;
  if (oldSinceMs >= sinceMs) return { rateLimited };

  for (const automation of automations) {
    const stat = await sweepCampaign({
      automation: automation,
      sinceMs: oldSinceMs,
      tokenCache: tokenCache,
      oldBefore: { beforeMs: sinceMs, maxPerSweep: old.maxPerSweep, spacingMs: old.spacingMs },
    }).catch(
      (error): SweepStat => ({
        campaign: automation.name,
        keywords: automation.keywords.join(","),
        matched: 0,
        alreadyReplied: 0,
        enqueued: 0,
        errors: [errMessage(error)],
      })
    );
    rateLimited ||= stat.rateLimited ?? false;
    await recordSweep(automation.workspaceId, { ...stat, campaign: `${stat.campaign} (old comments)` });
  }
  return { rateLimited };
}

async function sweepCampaign({
  automation,
  sinceMs,
  tokenCache,
  oldBefore,
}: {
  automation: {
    id: string;
    name: string;
    postId: string | null;
    postIds: string[];
    matchAnyPost: boolean;
    matchAnyWord: boolean;
    keywords: string[];
    wholeWordMatch: boolean;
    publicReplyEnabled: boolean;
    publicReplyMessage?: string | null;
    publicReplyMessages?: string[];
    instagramAccount: {
      id: string;
      instagramId: string;
      username: string;
      accessToken: string;
      provider: "META" | "ZERNIO";
      workspaceId: string;
      zernioAccountId: string | null;
    };
  };
  sinceMs: number;
  tokenCache: Map<string, InstagramContext | null>;
  // Set for the old-comment sweep: only comments older than beforeMs (the DM
  // window's start) are taken, and they are answered with a public reply.
  oldBefore?: { beforeMs: number; maxPerSweep: number; spacingMs: number };
}): Promise<SweepStat> {
  const account = automation.instagramAccount;
  const stat: SweepStat = {
    campaign: automation.name,
    keywords: automation.matchAnyWord
      ? "(any word)"
      : automation.keywords.join(","),
    matched: 0,
    alreadyReplied: 0,
    enqueued: 0,
    errors: [],
  };

  // Decrypt the account token once per sweep.
  let accessToken = tokenCache.get(account.id);
  if (accessToken === undefined) {
    try {
      accessToken = await createInstagramContext(account);
    } catch {
      accessToken = null;
    }
    tokenCache.set(account.id, accessToken);
  }
  if (!accessToken) {
    stat.errors.push("Failed to decrypt access token");
    return stat;
  }

  // Which media this campaign covers: its own posts (and their ad copies), or
  // the recent feed if it matches any post. sourcePost maps an ad's media id
  // back to the post it was made from.
  const mediaIds: string[] = [];
  const sourcePost = new Map<string, string>();
  const ownPosts = [
    ...new Set(
      [automation.postId, ...(automation.postIds ?? [])].filter(
        (id): id is string => Boolean(id)
      )
    ),
  ];
  if (ownPosts.length > 0) {
    for (const postId of ownPosts) {
      mediaIds.push(postId);
      sourcePost.set(postId, postId);
      for (const adMediaId of await adMediaFor(postId)) {
        if (sourcePost.has(adMediaId)) continue;
        mediaIds.push(adMediaId);
        sourcePost.set(adMediaId, postId);
      }
    }
  } else if (automation.matchAnyPost) {
    try {
      const media = await getUserMedia({
        context: accessToken,
        limit: RECENT_MEDIA_LIMIT,
      });
      mediaIds.push(...media.map((m) => m.id));
    } catch (error) {
      stat.errors.push(`Media list: ${errMessage(error)}`);
      if (isRateLimit(error)) stat.rateLimited = true;
    }
  }
  if (mediaIds.length === 0) return stat;

  const queue = getDMQueue();

  for (const mediaId of mediaIds) {
    let comments: InstagramComment[];
    try {
      comments = await getRecentMediaComments({
        context: accessToken,
        mediaId: mediaId,
        sinceMs: sinceMs,
      });
    } catch (error) {
      stat.errors.push(`Comments ${mediaId}: ${errMessage(error)}`);
      if (isRateLimit(error)) stat.rateLimited = true;
      continue;
    }

    // Keep only comments that (a) aren't the account's own, (b) match the
    // keyword, and (c) have no reply from the account owner yet.
    const needsAction = comments.filter((c) => {
      const authorId = c.from?.id;
      if (!authorId || authorId === account.instagramId) return false;
      if (
        oldBefore &&
        !(c.timestamp && Date.parse(c.timestamp) < oldBefore.beforeMs)
      ) {
        return false;
      }

      const matched = automation.matchAnyWord
        ? true
        : matchKeywords(
            c.text ?? "",
            automation.keywords,
            automation.wholeWordMatch
          ).matched;
      if (!matched) return false;
      stat.matched += 1;

      const ownerReplied = (c.replies?.data ?? []).some(
        (r) => r.from?.id === account.instagramId
      );
      if (ownerReplied) {
        stat.alreadyReplied += 1;
        return false;
      }
      return true;
    });
    if (needsAction.length === 0) continue;

    // Second guard against races: skip comments this campaign has already fully
    // handled. "Fully handled" depends on the campaign: if it posts a public
    // reply, the completion signal is publicReplySentAt (a DM alone is not
    // enough — the reply still has to land); otherwise a SENT DM is enough. This
    // is what lets a comment whose DM sent but whose public reply failed come
    // back and retry the reply.
    const logs = await prisma.dmLog.findMany({
      where: {
        automationId: automation.id,
        commentId: { in: needsAction.map((c) => c.id) },
      },
      select: {
        commentId: true, status: true, attempts: true, errorMessage: true,
        dmDeliveryUnconfirmed: true, publicReplySentAt: true,
        publicReplyDeliveryUnconfirmed: true, publicReplyError: true,
      },
    });
    // A public reply switched on with no text can never be posted. Waiting for
    // it would keep every comment "unhandled", and the oldest ones would then
    // fill each sweep's cap and starve the new comments.
    const wantsPublicReply =
      automation.publicReplyEnabled &&
      ((automation.publicReplyMessages ?? []).length > 0 ||
        Boolean(automation.publicReplyMessage));
    const handledSet = new Set(logs.filter((log) => {
      // An old comment is done once it got a DM earlier or a public reply was
      // attempted at all (sent, uncertain, or refused by Instagram).
      if (oldBefore) {
        return log.status === "SENT" || Boolean(log.publicReplySentAt) ||
          log.publicReplyDeliveryUnconfirmed || Boolean(log.publicReplyError);
      }
      const dmStopped = log.status === "SENT" || log.status === "SKIPPED_PLAN_LIMIT" ||
        log.dmDeliveryUnconfirmed || log.attempts >= MAX_COMMENT_SEND_ATTEMPTS ||
        (log.status === "FAILED" && hasLegacyUnconfirmedDelivery(log.errorMessage));
      const replyStopped = !wantsPublicReply ||
        log.publicReplySentAt || log.publicReplyDeliveryUnconfirmed;
      return dmStopped && replyStopped;
    }).map((log) => log.commentId));

    // Oldest first, so whoever commented earliest gets answered first, capped.
    const fresh = needsAction
      .filter(
        (c) =>
          !handledSet.has(c.id) &&
          !lastEnqueuedAt.has(`${automation.id}:${c.id}`)
      )
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
      .slice(0, oldBefore ? Math.max(0, oldBefore.maxPerSweep - stat.enqueued) : MAX_NEW_PER_SWEEP);

    for (const c of fresh) {
      // No deterministic jobId here: a retained completed/failed job from an
      // earlier sweep would otherwise be treated as a duplicate and silently
      // drop this add, so the comment would never be retried. Dedup is handled
      // above and by the worker's atomic, durable per-leg claims. Send attempts
      // are counted in DmLog across jobs, so a sweep cannot reset the budget.
      const job = {
        instagramAccountId: account.instagramId,
        accountConnectionId: account.id,
        commentId: c.id,
        commentText: c.text ?? "",
        commenterId: c.from!.id,
        commenterName: c.from?.username,
        mediaId,
        // When the sweep is looking at an ad, the campaign is bound to the post
        // the ad was made from: without this the worker matches nothing and
        // drops the comment, so the sweep would enqueue it again every five
        // minutes and never deliver it.
        originalMediaId:
          sourcePost.has(mediaId) && sourcePost.get(mediaId) !== mediaId
            ? sourcePost.get(mediaId)
            : undefined,
        source: "POLLING" as const,
      };
      if (oldBefore) {
        await queue.add(
          "process-comment",
          { ...job, publicOnly: true },
          { delay: stat.enqueued * oldBefore.spacingMs }
        );
      } else {
        await queue.add("process-comment", job);
      }
      lastEnqueuedAt.set(`${automation.id}:${c.id}`, Date.now());
      stat.enqueued += 1;
    }
  }

  return stat;
}

/**
 * Ad copies of a post, as seen in webhooks already received.
 *
 * Boosting a post gives it a second media id: comments left on the ad arrive
 * with the ad's `media.id` and the post's id in `original_media_id`. The sweep
 * would otherwise only ever look at the post itself, so a comment Meta fails to
 * deliver on the ad is lost for good — exactly the case this safety net exists
 * for, and the one where volume is highest.
 *
 * The ad ids are recovered from the webhooks themselves rather than from the
 * ads API, which would need ads_management on top of the permissions the app
 * already asks for. The trade-off: an ad becomes visible to the sweep only once
 * a single comment on it has arrived. That is enough for the failure being
 * covered here, where some webhooks arrive and others do not.
 */
export async function adMediaFor(postId: string): Promise<string[]> {
  try {
    const rows = await prisma.$queryRaw<{ mediaId: string | null }[]>`
      SELECT DISTINCT change->'value'->'media'->>'id' AS "mediaId"
      FROM "WebhookEvent" w,
           jsonb_array_elements(w.payload::jsonb->'entry') entry,
           jsonb_array_elements(entry->'changes') change
      WHERE change->>'field' = 'comments'
        AND change->'value'->'media'->>'original_media_id' = ${postId}
        AND w."createdAt" > now() - interval '90 days'
    `;
    return rows
      .map((r) => r.mediaId)
      .filter((id): id is string => Boolean(id) && id !== postId);
  } catch {
    // A failure here must not stop the sweep: the post itself is still checked.
    return [];
  }
}

async function recordSweep(
  workspaceId: string,
  stat: SweepStat
): Promise<void> {
  // Only log when something happened or something went wrong.
  if (stat.enqueued === 0 && stat.errors.length === 0) return;

  await prisma.operationalEvent
    .create({
      data: {
        workspaceId,
        source: "SYSTEM",
        level: stat.errors.length > 0 ? "WARNING" : "INFO",
        message: `Comment sweep "${stat.campaign}" [${stat.keywords}]: ${stat.enqueued} enqueued, ${stat.matched} matched, ${stat.alreadyReplied} already replied`,
        payload: { ...stat },
      },
    })
    .catch(() => {});
}
