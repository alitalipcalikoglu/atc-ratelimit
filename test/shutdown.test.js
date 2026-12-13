import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { Config } from '../src/config.js';
import { testConfig } from './helpers.js';

const ecosystem = createRequire(import.meta.url)('../ecosystem.config.cjs').apps[0];

test('shutdown: forceExitMs is derived from the longest in-flight operation and the audit drain budget; PM2 and Docker budgets exceed it', () => {
  const c = testConfig();
  assert.equal(c.forceExitMs, 16_000, 'the default budget the ecosystem comment and READINESS state');
  assert.equal(c.forceExitMs, Config.REQUEST_DRAIN_MS + c.counterFlushMs + c.auditDrainMs + Config.SHUTDOWN_MARGIN_MS);
  assert.equal(testConfig({ COUNTER_FLUSH_MS: '2000', AUDIT_DRAIN_MS: '30s' }).forceExitMs, 42_000);
  assert.ok(ecosystem.kill_timeout > c.forceExitMs, `kill_timeout ${ecosystem.kill_timeout} must exceed forceExitMs ${c.forceExitMs}`);
  assert.equal(ecosystem.wait_ready, true);
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^HEALTHCHECK /m);
  assert.match(dockerfile, /^STOPSIGNAL SIGTERM$/m);
  assert.match(dockerfile, new RegExp(`stop -t ${Math.ceil(ecosystem.kill_timeout / 1000)}`), 'the Dockerfile names the same stop budget as PM2');
});
