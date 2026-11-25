#!/usr/bin/env node
// Runs wrangler against wrangler.deploy.jsonc (your deployment config, git-ignored) when it exists,
// otherwise against the committed template wrangler.jsonc. Usage: node scripts/wrangler.mjs <args...>
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const deploy = join(root, "wrangler.deploy.jsonc");
const args = process.argv.slice(2);
const hasConfig = args.some((a) => a === "-c" || a === "--config" || a.startsWith("--config="));
const full = !hasConfig && existsSync(deploy) ? ["--config", deploy, ...args] : args;
const res = spawnSync("npx", ["--no-install", "wrangler", ...full], { cwd: root, stdio: "inherit" });
process.exit(res.status ?? 1);
