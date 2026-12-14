import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Database } from '../src/db.js';
import { Bucket } from '../src/domain/bucket.js';
import { RateLimitError } from '../src/domain/errors.js';
import { RateLimitService } from '../src/domain/rate-limit-service.js';
import { BlockStore } from '../src/store/block-store.js';
import { CounterStore } from '../src/store/counter-store.js';
import { MemoryCounterBackend } from '../src/store/memory-counter-backend.js';
import { OverrideStore } from '../src/store/override-store.js';
import { PolicyStore } from '../src/store/policy-store.js';
import { bearer, buildApp, CHECK_KEY, READ_KEY, RW_KEY, testConfig, testService, WRITE_KEY } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'ratelimit-alg-'));
after(() => rmSync(dir, { recursive: true, force: true }));
/** @param {import('light-my-request').Response} r */
const json = (r) => JSON.parse(r.body);

// ---------------------------------------------------------------- bucket arithmetic

test('Bucket: token bucket starts full, refills at rate up to capacity, denies with the exact wait', () => {
  const spec = { kind: /** @type {const} */ ('token'), capacity: 3, rate: 1 };
  let st = Bucket.state(spec, null, 0, 1);
  assert.deepEqual([st.allowed, st.remaining, st.limit, st.window], [true, 2, 3, 0]);
  let b = Bucket.apply(spec, null, 0, 3);
  assert.equal(b.level, 0);
  st = Bucket.state(spec, b, 0, 1);
  assert.deepEqual([st.allowed, st.retryAfter], [false, 1]);
  st = Bucket.state(spec, b, 1_500, 1);
  assert.deepEqual([st.allowed, st.remaining], [true, 0], '1.5 tokens after 1.5 s: one check fits');
  assert.equal(Bucket.level(spec, b, 60_000), 3, 'never above capacity');
  assert.equal(b.idleAt, 3_000, 'back to full after capacity / rate seconds');
  b = Bucket.apply(spec, b, 0, -10);
  assert.equal(b.level, 3, 'a release never overfills');
  assert.equal(Bucket.state({ ...spec, capacity: 0 }, null, 0, 0).retryAfter, null, 'capacity 0 blocks');
});

test('Bucket: leaky bucket starts empty, drains at rate, denies once level + cost exceeds capacity', () => {
  const spec = { kind: /** @type {const} */ ('leaky'), capacity: 2, rate: 0.5 };
  let b = Bucket.apply(spec, null, 0, 2);
  assert.equal(b.level, 2);
  let st = Bucket.state(spec, b, 0, 1);
  assert.deepEqual([st.allowed, st.retryAfter], [false, 2], 'one unit drains in 2 s');
  st = Bucket.state(spec, b, 2_000, 1);
  assert.deepEqual([st.allowed, st.remaining], [true, 0]);
  b = Bucket.apply(spec, b, 0, -5);
  assert.equal(b.level, 0, 'a release never goes below empty');
});

// ---------------------------------------------------------------- service

test('Service: token_bucket and leaky_bucket policies check, batch all-or-nothing with sliding, release, usage, top', () => {
  const { service, clock } = testService();
  service.createPolicy({ name: 'tok', algorithm: 'token_bucket', capacity: 2, refillPerSec: 1 }, 'admin');
  service.createPolicy({ name: 'leak', algorithm: 'leaky_bucket', capacity: 2, drainPerSec: 1 }, 'admin');
  service.createPolicy({ name: 'win', limits: [{ window: 60, limit: 10 }] }, 'admin');
  assert.equal(service.check({ policy: 'tok', subject: 'a' }).allowed, true);
  assert.equal(service.check({ policy: 'tok', subject: 'a' }).allowed, true);
  const denied = service.check({ policy: 'tok', subject: 'a' });
  assert.deepEqual([denied.allowed, denied.reason, denied.algorithm, denied.retryAfter], [false, 'limited', 'token_bucket', 1]);
  clock.t += 1_000;
  assert.equal(service.check({ policy: 'tok', subject: 'a' }).allowed, true, 'one token refilled');

  // Batch: the leaky bucket fits, the token bucket does not → nothing consumed anywhere.
  const r = service.checkMany([{ policy: 'leak', subject: 'a' }, { policy: 'win', subject: 'a' }, { policy: 'tok', subject: 'a' }]);
  assert.equal(r.allowed, false);
  assert.equal(service.usage('leak', 'a').decision.limits[0].used, 0, 'leaky bucket untouched by the denied batch');
  assert.equal(service.usage('win', 'a').decision.limits[0].used, 0);

  service.check({ policy: 'leak', subject: 'a', cost: 2 });
  assert.equal(service.check({ policy: 'leak', subject: 'a' }).allowed, false);
  const rel = service.release({ policy: 'leak', subject: 'a', consumedAt: new Date(clock.t - 3_600_000).toISOString() });
  assert.deepEqual([rel.allowed, rel.limits[0].used], [true, 1], 'a bucket release ignores consumedAt windows and gives the unit back now');
  assert.deepEqual(service.top('leak', undefined, 10), { window: 0, limit: 2, items: [{ subject: 'a', used: 1 }], next: null });
  assert.throws(() => service.top('leak', 60, 10), (/** @type {any} */ e) => e.code === 'UNKNOWN_WINDOW');
  assert.throws(() => service.check({ policy: 'tok', subject: 'a', cost: 3 }), (/** @type {any} */ e) => e.code === 'COST_TOO_HIGH');
});

test('Service: policy definition validation per algorithm, override shape per algorithm, switching algorithm forgets counters and overrides', () => {
  const { service } = testService();
  /** @type {object[]} */
  const bad = [
    { name: 'a', algorithm: 'token_bucket', capacity: 5 },
    { name: 'a', algorithm: 'token_bucket', capacity: 5, drainPerSec: 1 },
    { name: 'a', algorithm: 'leaky_bucket', capacity: 5, drainPerSec: 0 },
    { name: 'a', algorithm: 'token_bucket', capacity: 5, refillPerSec: 1, limits: [{ window: 1, limit: 1 }] },
    { name: 'a', limits: [{ window: 1, limit: 1 }], capacity: 3 },
    { name: 'a', algorithm: 'fixed', limits: [{ window: 1, limit: 1 }] },
    { name: 'a' },
  ];
  for (const b of bad) assert.throws(() => service.createPolicy(/** @type {any} */ (b), 't'), (/** @type {any} */ e) => e instanceof RateLimitError && e.code === 'INVALID_LIMITS', JSON.stringify(b));
  service.createPolicy({ name: 'tok', algorithm: 'token_bucket', capacity: 5, refillPerSec: 1 }, 't');
  assert.throws(() => service.setOverride('tok', 'vip', { limits: [{ window: 1, limit: 1 }] }, 't'), (/** @type {any} */ e) => e.code === 'INVALID_LIMITS');
  service.setOverride('tok', 'vip', { capacity: 50 }, 't');
  for (let i = 0; i < 6; i++) service.check({ policy: 'tok', subject: 'vip' });
  assert.equal(service.usage('tok', 'vip').decision.source, 'override');
  assert.equal(service.usage('tok', 'vip').decision.limit, 50);
  service.setOverride('tok', 'mute', { capacity: 0 }, 't');
  assert.deepEqual([service.check({ policy: 'tok', subject: 'mute' }).blocked, service.check({ policy: 'tok', subject: 'mute' }).reason], [true, 'blocked']);
  // Same algorithm: fields merge.
  const p = service.updatePolicy('tok', { capacity: 7 });
  assert.deepEqual([p.capacity, p.refill_per_sec], [7, 1]);
  // Switching needs a full definition and forgets counters and overrides.
  assert.throws(() => service.updatePolicy('tok', { algorithm: 'leaky_bucket', capacity: 3 }), (/** @type {any} */ e) => e.code === 'INVALID_LIMITS');
  service.updatePolicy('tok', { algorithm: 'sliding', limits: [{ window: 60, limit: 2 }] });
  assert.equal(service.overrides.count('tok'), 0);
  assert.equal(service.usage('tok', 'vip').decision.limits[0].used, 0);
  assert.equal(service.usage('tok', 'vip').decision.algorithm, 'sliding');
});

test('Service: dryRun counts and reports wouldDeny but always allows; it never denies a batch; mirrors enforcement', () => {
  const { service } = testService();
  service.createPolicy({ name: 'trial', limits: [{ window: 60, limit: 2 }], dryRun: true }, 't');
  service.createPolicy({ name: 'real', limits: [{ window: 60, limit: 5 }] }, 't');
  const d = [1, 2, 3, 4].map(() => service.check({ policy: 'trial', subject: 's' }));
  assert.deepEqual(d.map((x) => [x.allowed, x.wouldDeny, x.dryRun]), [[true, false, true], [true, false, true], [true, true, true], [true, true, true]]);
  assert.equal(d[3].reason, null);
  assert.equal(service.usage('trial', 's').decision.limits[0].used, 2, 'counts what enforcement would have consumed, so the deny rate is the real one');
  assert.equal(service.dryRunDenials.get('trial'), 2);
  const batch = service.checkMany([{ policy: 'trial', subject: 's' }, { policy: 'real', subject: 's' }]);
  assert.equal(batch.allowed, true, 'a dry-run check never denies its batch');
  assert.equal(service.usage('real', 's').decision.limits[0].used, 1);
  assert.equal(service.check({ policy: 'trial', subject: 's' }, { peek: true }).wouldDeny, true);
  assert.equal(service.dryRunDenials.get('trial'), 3, 'peek checks are not counted (the batch one is)');
  service.updatePolicy('trial', { dryRun: false });
  assert.equal(service.check({ policy: 'trial', subject: 's' }).allowed, false, 'enforcing after dryRun is switched off');
});

test('Service: a blocked subject is refused with reason blocked without counting; expiry; the batch goes with it; dry-run does not lift a block', () => {
  const { service, clock } = testService();
  service.createPolicy({ name: 'api', limits: [{ window: 60, limit: 5 }], dryRun: true }, 't');
  service.createPolicy({ name: 'login', limits: [{ window: 60, limit: 5 }] }, 't');
  const { created } = service.setBlock('api', { subject: 'bad', reason: 'abuse', expiresAt: new Date(clock.t + 120_000).toISOString() }, 't');
  assert.equal(created, true);
  assert.equal(service.setBlock('api', { subject: 'bad', reason: 'abuse again', expiresAt: new Date(clock.t + 120_000).toISOString() }, 't').created, false, 'a second block replaces the first');
  const d = service.check({ policy: 'api', subject: 'bad' });
  assert.deepEqual([d.allowed, d.reason, d.blocked, d.retryAfter], [false, 'blocked', true, 120]);
  assert.equal(service.usage('api', 'bad').decision.limits[0].used, 0, 'not counted');
  const batch = service.checkMany([{ policy: 'login', subject: 'bad' }, { policy: 'api', subject: 'bad' }]);
  assert.equal(batch.allowed, false);
  assert.equal(service.usage('login', 'bad').decision.limits[0].used, 0, 'nothing in the batch consumed');
  assert.equal(service.blockedChecks.get('api'), 2);
  assert.throws(() => service.setBlock('api', { subject: 'x', expiresAt: '2000-01-01T00:00:00Z' }, 't'), (/** @type {any} */ e) => e.code === 'INVALID_BLOCK');
  clock.t += 121_000;
  assert.equal(service.check({ policy: 'api', subject: 'bad' }).allowed, true, 'expired block no longer applies');
  assert.equal(service.cleanup().blocks, 1);
  assert.throws(() => service.removeBlock('api', 'bad'), (/** @type {any} */ e) => e.code === 'BLOCK_NOT_FOUND');
});

test('Service: resetMany forgets the named subjects or every subject, in the memory backend too', () => {
  const db = new Database(':memory:');
  const counters = new CounterStore(db);
  const backend = new MemoryCounterBackend(counters, { flushMs: 60_000, now: () => 0 });
  const service = new RateLimitService({ backend, policies: new PolicyStore(db), overrides: new OverrideStore(db), blocks: new BlockStore(db), options: testConfig(), now: () => 0 });
  service.createPolicy({ name: 'w', limits: [{ window: 60, limit: 5 }] }, 't');
  service.createPolicy({ name: 'b', algorithm: 'token_bucket', capacity: 5, refillPerSec: 0.001 }, 't');
  for (const s of ['a', 'b', 'c']) { service.check({ policy: 'w', subject: s }); service.check({ policy: 'b', subject: s }); }
  backend.flush();
  assert.deepEqual(service.resetMany('w', { subjects: ['a', 'b', 'a'] }), { removed: 2, subjects: 2 });
  assert.equal(service.usage('w', 'a').decision.limits[0].used, 0);
  assert.equal(service.usage('w', 'c').decision.limits[0].used, 1);
  assert.deepEqual(service.resetMany('b', { all: true }), { removed: 3, subjects: null });
  assert.equal(service.usage('b', 'c').decision.remaining, 5);
  assert.equal(counters.bucket('b', 'c'), null, 'gone from SQLite too, so a restart does not bring it back');
  assert.throws(() => service.resetMany('w', { subjects: Array.from({ length: 501 }, (_, i) => `s${i}`) }), (/** @type {any} */ e) => e.code === 'BATCH_TOO_LARGE');
});

test('MemoryCounterBackend: bucket states flush to SQLite and load back at start', () => {
  const db = new Database(':memory:');
  const counters = new CounterStore(db);
  const mk = () => new RateLimitService({ backend: new MemoryCounterBackend(counters, { flushMs: 60_000, now: () => 0 }), policies: new PolicyStore(db), overrides: new OverrideStore(db), blocks: new BlockStore(db), options: testConfig(), now: () => 0 });
  const first = mk();
  first.createPolicy({ name: 'b', algorithm: 'leaky_bucket', capacity: 3, drainPerSec: 0.001 }, 't');
  first.check({ policy: 'b', subject: 'x', cost: 2 });
  /** @type {MemoryCounterBackend} */ (first.backend).stop();
  const second = mk();
  assert.equal(second.usage('b', 'x').decision.limits[0].used, 2);
  assert.equal(second.check({ policy: 'b', subject: 'x', cost: 2 }).allowed, false);
});

test('migration v2: a v1 database keeps its policies as sliding, gains buckets and blocks', () => {
  const file = join(dir, 'v1.db');
  class V1 extends Database { static MIGRATIONS = [Database.MIGRATIONS[0]]; }
  const old = new V1(file);
  old.raw.prepare(`INSERT INTO policies (name, description, limits, created_by, created_at, updated_at) VALUES ('api', '', '[{"window":60,"limit":3}]', 't', 0, 0)`).run();
  old.close();
  const db = new Database(file);
  try {
    assert.equal(db.schemaVersion, 2);
    const row = new PolicyStore(db).require('api');
    assert.deepEqual([row.algorithm, row.capacity, row.dry_run], ['sliding', null, 0]);
    assert.equal(new BlockStore(db).count('api', 0), 0);
  } finally { db.close(); }
});

// ---------------------------------------------------------------- HTTP

test('API: algorithm and dryRun on policies; check reports reason, wouldDeny, algorithm', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  let res = await app.inject({ method: 'POST', url: '/v1/policies', headers: bearer(RW_KEY), payload: { name: 'tok', algorithm: 'token_bucket', capacity: 1, refillPerSec: 0.5, dryRun: true } });
  assert.equal(res.statusCode, 201, res.body);
  assert.deepEqual([json(res).policy.algorithm, json(res).policy.capacity, json(res).policy.refillPerSec, json(res).policy.drainPerSec, json(res).policy.dryRun, json(res).policy.limits], ['token_bucket', 1, 0.5, null, true, []]);
  res = await app.inject({ method: 'POST', url: '/v1/policies', headers: bearer(RW_KEY), payload: { name: 'bad', algorithm: 'token_bucket', capacity: 1 } });
  assert.deepEqual([res.statusCode, json(res).error.code], [400, 'INVALID_LIMITS']);
  for (let i = 0; i < 2; i++) res = await app.inject({ method: 'POST', url: '/v1/check', headers: bearer(CHECK_KEY), payload: { policy: 'tok', subject: 's' } });
  assert.deepEqual([json(res).allowed, json(res).wouldDeny, json(res).dryRun, json(res).reason, json(res).algorithm], [true, true, true, null, 'token_bucket']);
  res = await app.inject({ method: 'PATCH', url: '/v1/policies/tok', headers: bearer(RW_KEY), payload: { dryRun: false } });
  assert.equal(json(res).policy.dryRun, false);
  res = await app.inject({ method: 'POST', url: '/v1/check', headers: bearer(CHECK_KEY), payload: { policy: 'tok', subject: 's' } });
  assert.deepEqual([json(res).allowed, json(res).reason], [false, 'limited']);
  res = await app.inject({ url: '/metrics', headers: bearer(READ_KEY) });
  assert.match(res.body, /ratelimit_dry_run_denials_total\{policy="tok"\} 1/);
});

test('API: subject blocks — create (201/200), list with opaque cursor, check refused, delete; roles and audit config', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  await app.inject({ method: 'POST', url: '/v1/policies', headers: bearer(RW_KEY), payload: { name: 'api', limits: [{ window: 60, limit: 10 }] } });
  let res = await app.inject({ method: 'POST', url: '/v1/policies/api/blocks', headers: bearer(READ_KEY), payload: { subject: 'ip:1' } });
  assert.equal(res.statusCode, 403, 'read keys cannot block');
  for (const s of ['ip:1', 'ip:2', 'ip:3']) {
    res = await app.inject({ method: 'POST', url: '/v1/policies/api/blocks', headers: bearer(WRITE_KEY), payload: { subject: s, reason: 'scraper' } });
    assert.equal(res.statusCode, 201, res.body);
  }
  assert.equal(res.headers.location, '/v1/policies/api/blocks/ip%3A3');
  res = await app.inject({ method: 'POST', url: '/v1/policies/api/blocks', headers: bearer(WRITE_KEY), payload: { subject: 'ip:3', reason: 'again', expiresAt: new Date(Date.parse('2026-09-17T10:00:00Z') + 60_000).toISOString() } });
  assert.deepEqual([res.statusCode, json(res).block.reason], [200, 'again']);
  res = await app.inject({ method: 'POST', url: '/v1/policies/api/blocks', headers: bearer(WRITE_KEY), payload: { subject: 'ip:4', bogus: 1 } });
  assert.equal(res.statusCode, 400);
  res = await app.inject({ url: '/v1/policies/api/blocks?limit=2', headers: bearer(READ_KEY) });
  assert.deepEqual([json(res).items.map((/** @type {any} */ b) => b.subject), json(res).total], [['ip:1', 'ip:2'], 3]);
  assert.match(json(res).nextCursor, /^[A-Za-z0-9_-]+$/);
  res = await app.inject({ url: `/v1/policies/api/blocks?limit=2&cursor=${json(res).nextCursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual([json(res).items.map((/** @type {any} */ b) => b.subject), json(res).nextCursor], [['ip:3'], null]);
  res = await app.inject({ url: '/v1/policies/api/blocks?cursor=bm90LWpzb24', headers: bearer(READ_KEY) });
  assert.deepEqual([res.statusCode, json(res).error.code], [400, 'INVALID_CURSOR']);
  res = await app.inject({ method: 'POST', url: '/v1/check', headers: bearer(CHECK_KEY), payload: { policy: 'api', subject: 'ip:1' } });
  assert.deepEqual([json(res).allowed, json(res).reason, json(res).blocked, json(res).retryAfter], [false, 'blocked', true, null]);
  res = await app.inject({ url: '/v1/policies/api/subjects/ip:1', headers: bearer(READ_KEY) });
  assert.equal(json(res).block.reason, 'scraper');
  res = await app.inject({ method: 'DELETE', url: '/v1/policies/api/blocks/ip:1', headers: bearer(WRITE_KEY) });
  assert.equal(res.statusCode, 204);
  res = await app.inject({ method: 'DELETE', url: '/v1/policies/api/blocks/ip:1', headers: bearer(WRITE_KEY) });
  assert.deepEqual([res.statusCode, json(res).error.code], [404, 'BLOCK_NOT_FOUND']);
  res = await app.inject({ method: 'POST', url: '/v1/check', headers: bearer(CHECK_KEY), payload: { policy: 'api', subject: 'ip:1' } });
  assert.equal(json(res).allowed, true);
  res = await app.inject({ url: '/v1/policies/api', headers: bearer(READ_KEY) });
  assert.equal(json(res).policy.blocks, 2);
});

test('API: bulk reset — subjects with a write key, all only with an admin key, 413 above 500, 400 for both or neither', async (t) => {
  const { app } = await buildApp({ RATELIMIT_API_KEYS: `console:${RW_KEY},viewer:${READ_KEY}:read,admin:${WRITE_KEY}:write,gateway:${CHECK_KEY}:check,root:${'a'.repeat(40)}:admin` });
  t.after(() => app.close());
  await app.inject({ method: 'POST', url: '/v1/policies', headers: bearer(RW_KEY), payload: { name: 'api', limits: [{ window: 60, limit: 10 }] } });
  for (const s of ['a', 'b', 'c']) await app.inject({ method: 'POST', url: '/v1/check', headers: bearer(CHECK_KEY), payload: { policy: 'api', subject: s } });
  let res = await app.inject({ method: 'POST', url: '/v1/policies/api/subjects/reset', headers: bearer(WRITE_KEY), payload: { subjects: ['a', 'b'] } });
  assert.deepEqual([res.statusCode, json(res)], [200, { removed: 2, subjects: 2 }]);
  res = await app.inject({ method: 'POST', url: '/v1/policies/api/subjects/reset', headers: bearer(WRITE_KEY), payload: { all: true } });
  assert.deepEqual([res.statusCode, json(res).error.code], [403, 'FORBIDDEN']);
  res = await app.inject({ method: 'POST', url: '/v1/policies/api/subjects/reset', headers: bearer(READ_KEY), payload: { subjects: ['a'] } });
  assert.equal(res.statusCode, 403);
  res = await app.inject({ method: 'POST', url: '/v1/policies/api/subjects/reset', headers: bearer(WRITE_KEY), payload: { subjects: Array.from({ length: 501 }, (_, i) => `s${i}`) } });
  assert.deepEqual([res.statusCode, json(res).error.code], [413, 'BATCH_TOO_LARGE']);
  for (const payload of [{}, { subjects: [] }, { all: false }]) {
    res = await app.inject({ method: 'POST', url: '/v1/policies/api/subjects/reset', headers: bearer(WRITE_KEY), payload });
    assert.equal(res.statusCode, 400, JSON.stringify(payload));
  }
  res = await app.inject({ method: 'POST', url: '/v1/policies/api/subjects/reset', headers: bearer('a'.repeat(40)), payload: { subjects: ['a'], all: true } });
  assert.equal(res.statusCode, 400, 'subjects and all together');
  res = await app.inject({ method: 'POST', url: '/v1/policies/api/subjects/reset', headers: bearer('a'.repeat(40)), payload: { all: true } });
  assert.deepEqual([res.statusCode, json(res)], [200, { removed: 1, subjects: null }]);
});
