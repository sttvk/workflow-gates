// Recording the owner's approvals. Shared by the two places only the owner reaches:
//   owner-commands.mjs   "approve <feature>" typed in an interactive Claude Code session
//   scripts/approve.mjs  the same, run in the owner's own terminal (e.g. over SSH)
// Both apply exactly these checks. An approval is tied to the spec's exact contents.
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  featureOf, specPaths, readJson, approvalFile, planReceipt, blobOfFile, allCheckouts, currentBranch,
  recordsDir, scriptCmd, isSmallChange, revokedFile, specRoundsFile,
} from "./lib.mjs";

/**
 * The spec as it is right now: its content hash in every checkout of this feature
 * (the feature branch and its ticket branches). Not "the last version reviewed",
 * so re-running an old review can't redirect the owner's approval.
 */
function currentSpecs(root, feature, cfg) {
  const { spec } = specPaths(feature, cfg);
  const blobs = new Set();
  for (const wt of allCheckouts(root)) {
    const branch = currentBranch(wt);
    if (branch && featureOf(branch, cfg) === feature) {
      const blob = blobOfFile(wt, spec);
      if (blob) blobs.add(blob);
    }
  }
  return [...blobs];
}

/** Approve the current, reviewed spec of `feature`. Returns { ok, forOwner, forClaude }. */
export function approveSpec(root, feature, cfg, by) {
  const { spec } = specPaths(feature, cfg);
  const small = isSmallChange(feature, cfg);
  const current = currentSpecs(root, feature, cfg);
  if (current.length > 1) {
    return {
      ok: false,
      forOwner: `✗ Not approved: ${spec} differs between the worktrees of ${feature}. Claude will make them match first.`,
      forClaude: `The owner typed "approve ${feature}" but it was NOT recorded: ${spec} has ${current.length} different versions ` +
        "across the feature's worktrees. Make them identical, review it, and ask again.",
    };
  }
  const latest = current.length ? readJson(planReceipt(root, cfg, "spec", current[0])) : null;
  if (!latest?.passed) {
    const why = !current.length
      ? `${spec} isn't checked out in any worktree of ${feature}`
      : !latest
        ? `the current version of ${spec} hasn't been reviewed yet`
        : `the review of the current ${spec} found ${latest.blocking} problem(s) for the agents to fix and ${latest.decisions} open decision(s) for you`;
    return {
      ok: false,
      forOwner: `✗ Not approved: ${why}. Claude will finish the ${small ? "note" : "spec"} review first.`,
      forClaude: `The owner typed "approve ${feature}" but it was NOT recorded: ${why}. Run ` +
        `\`${scriptCmd("review-plan")} spec <worktree>\`, fix blocking problems, put the ` +
        "owner's answers in the Owner Decisions section, and ask them to approve again once it passes.",
    };
  }

  const record = { feature, spec, blob: latest.blob, at: new Date().toISOString(), by };
  mkdirSync(path.dirname(approvalFile(root, cfg, latest.blob)), { recursive: true });
  writeFileSync(approvalFile(root, cfg, latest.blob), JSON.stringify(record, null, 2));
  rmSync(revokedFile(root, cfg, latest.blob), { force: true });
  return {
    ok: true,
    forOwner:
      `✓ Approved ${feature} (${small ? "note" : "spec"} version ${latest.blob.slice(0, 8)}, reviewed ${latest.at.slice(0, 16)}).\n` +
      (small ? "" : `Decisions you approved:\n${latest.ownerDecisions || "(none recorded)"}\n`) +
      `If any of this is wrong, type: revoke ${feature}`,
    forClaude: `The owner approved ${spec} version ${latest.blob.slice(0, 8)} (the hook recorded it; never create approval ` +
      "files). Any edit to it voids the approval. " +
      (small ? "Next: the implementer makes the change test-first on this branch, then the code review."
        : "Next: the planner writes the tickets, then the tickets review."),
  };
}

/**
 * Allow more spec review rounds after review.specReview.maxRounds failed in a row: the owner has
 * heard the remaining problems and wants the agents to keep going. Returns { ok, forOwner, forClaude }.
 */
/** True when `feature`'s spec review has used up its rounds and waits for the owner's "continue". */
export function specReviewPaused(root, feature, cfg) {
  const { maxRounds } = cfg.review.specReview;
  const rounds = readJson(specRoundsFile(root, cfg, feature));
  return !!maxRounds && !!rounds && rounds.failed >= (rounds.base ?? 0) + maxRounds;
}

export function continueSpecReview(root, feature, cfg) {
  const { maxRounds } = cfg.review.specReview;
  const file = specRoundsFile(root, cfg, feature);
  const rounds = readJson(file);
  if (!specReviewPaused(root, feature, cfg)) {
    return {
      ok: false,
      forOwner: `✗ Nothing to continue: the spec review of ${feature} isn't paused.`,
      forClaude: `The owner typed "continue ${feature}", but its spec review isn't paused, so nothing changed.`,
    };
  }
  // The next maxRounds failed rounds are allowed, counted from here.
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ ...rounds, base: rounds.failed, continuedAt: new Date().toISOString() }, null, 2));
  return {
    ok: true,
    forOwner: `✓ ${feature}: ${maxRounds} more spec review round(s) allowed.`,
    forClaude: `The owner typed "continue ${feature}": ${maxRounds} more spec review round(s) are allowed (the hook recorded it). ` +
      "Apply any direction they gave (for example a narrower scope), start a new planner for the fixes, and run the spec review again.",
  };
}

/** Take back every approval of `feature`. Returns { ok, forOwner, forClaude }. */
export function revokeSpec(root, feature, cfg) {
  const dir = recordsDir(root, cfg, "approvals");
  const removed = existsSync(dir) ? readdirSync(dir).filter((f) => readJson(path.join(dir, f))?.feature === feature) : [];
  for (const f of removed) rmSync(path.join(dir, f));
  // A small change approved by its review alone: mark the current note versions revoked, so only
  // the owner's typed "approve" (or a changed, re-reviewed note) lets code through again.
  if (isSmallChange(feature, cfg)) {
    mkdirSync(dir, { recursive: true });
    for (const blob of currentSpecs(root, feature, cfg)) {
      writeFileSync(revokedFile(root, cfg, blob), JSON.stringify({ feature, blob, at: new Date().toISOString() }, null, 2));
    }
  }
  return {
    ok: true,
    forOwner: `✓ Revoked ${removed.filter((f) => !f.startsWith("revoked-")).length} approval(s) of ${feature}.`,
    forClaude: `The owner revoked the approval of ${feature}. No code may be written for it until they approve again. ` +
      "Ask what they want changed, in business terms.",
  };
}
