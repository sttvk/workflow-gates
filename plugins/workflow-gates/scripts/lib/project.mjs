// The start every script shares: find the repo and its config, or stop with a clear message.
import path from "node:path";
import { loadConfig, repoRoot } from "../../hooks/lib.mjs";

export const die = (msg) => { console.error(`✗ ${msg}`); process.exit(1); };

/** { root, cfg } for the checkout containing `dir`. Config always comes from the main checkout. */
export function openProject(dir) {
  const root = repoRoot(path.resolve(dir)) ?? die(`${dir} is not inside a git repo.`);
  let cfg;
  try {
    cfg = loadConfig(root);
  } catch (err) {
    die(err.message);
  }
  return { root, cfg: cfg ?? die("This project hasn't opted in: there is no .claude/workflow.json in its main checkout.") };
}
