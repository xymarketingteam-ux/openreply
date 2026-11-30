-- A comment past the 7-day DM window that was answered with a public reply.
ALTER TYPE "DmStatus" ADD VALUE IF NOT EXISTS 'PUBLIC_REPLY' AFTER 'SENT';
