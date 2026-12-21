// OWNER ONLY. Approve or revoke a spec (or small-change note) from your own terminal, for when
// you aren't at the Claude Code session, e.g. over SSH from your phone. Same checks as typing
// "approve <feature>" in Claude Code: the spec's current version must have passed its review.
//
//   node <plugin>/scripts/approve.mjs <feature>            e.g. feat/billing or fix/login-typo
//   node <plugin>/scripts/approve.mjs --revoke <feature>
//   node <plugin>/scripts/approve.mjs --continue <feature>   allow more spec review rounds
//
// Run it anywhere inside the project. It refuses to run inside a Claude session, and the agents'
// hooks block it, so only a person at a terminal can approve.
import { startedByClaude, featureOf, logEvent } from "../hooks/lib.mjs";
import { approveSpec, continueSpecReview, revokeSpec } from "../hooks/approvals.mjs";
import { die, openProject } from "./lib/project.mjs";

const why = startedByClaude();
if (why) die(`approve must be run by the owner in their own terminal window: ${why}.`);

const revoke = process.argv.includes("--revoke");
const resume = process.argv.includes("--continue");
const name = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? die("Usage: approve.mjs [--revoke | --continue] <feature>");
const { root, cfg } = openProject(process.cwd());
const feature = featureOf(name, cfg);
const r = revoke ? revokeSpec(root, feature, cfg) : resume ? continueSpecReview(root, feature, cfg) : approveSpec(root, feature, cfg, "owner, in their own terminal");
logEvent(root, cfg, {
  kind: "owner", target: `${revoke ? "revoke" : resume ? "continue" : "approve"} ${feature}`, via: "terminal",
  decision: r.ok ? "allow" : "refused", reason: r.forOwner,
});
console.log(r.forOwner);
process.exit(r.ok ? 0 : 1);
