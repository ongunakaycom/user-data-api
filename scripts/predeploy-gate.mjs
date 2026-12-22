#!/usr/bin/env node
/**
 * Pre-deploy release gate for the Cloudflare Pages Replay Production surface.
 *
 * Every check must pass before deploy-pages.yml is allowed to touch Cloudflare:
 * frozen lockfile install, telemetry allowlist/determinism + schema checks,
 * Cloudflare Pages routing/headers checks, lint, build, Vitest, and audit.
 */
import { spawnSync } from 'node:child_process';

const pnpmExecPath = process.env.npm_execpath;
const directPnpm = Boolean(pnpmExecPath && /\.[cm]?js$/i.test(pnpmExecPath));
const command = directPnpm ? process.execPath : process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const commandPrefix = directPnpm ? [pnpmExecPath] : [];

const steps = [
  ['pnpm', ['install', '--frozen-lockfile']],
  ['pnpm', ['run', 'verify:telemetry']],
  ['pnpm', ['run', 'verify:pages']],
  ['pnpm', ['run', 'lint']],
  ['pnpm', ['run', 'build']],
  ['pnpm', ['run', 'test']],
  ['pnpm', ['audit']],
];

for (const [, args] of steps) {
  const label = `pnpm ${args.join(' ')}`;
  console.log(`\n[predeploy] ${label}`);
  const result = spawnSync(command, [...commandPrefix, ...args], {
    stdio: 'inherit',
    shell: !directPnpm && process.platform === 'win32',
    env: { ...process.env, CI: process.env.CI ?? '1' },
  });
  if (result.error) {
    console.error(`[predeploy] failed to start: ${label}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`[predeploy] gate failed (exit ${result.status}): ${label}`);
    process.exit(result.status ?? 1);
  }
}

console.log('\n[predeploy] all pre-deploy checks passed');
