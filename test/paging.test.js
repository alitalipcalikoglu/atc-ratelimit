import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHECK_KEY, READ_KEY, WRITE_KEY, bearer, buildApp } from './helpers.js';

const json = (/** @type {{ body: string }} */ r) => JSON.parse(r.body);
const enc = (/** @type {object} */ o) => Buffer.from(JSON.stringify(o)).toString('base64url');

/** @param {import('fastify').FastifyInstance} app @param {string} url @returns {Promise<any[]>} every item, page by page */
async function all(app, url) {
  /** @type {any[]} */ const items = [];
  /** @type {string|null} */ let cursor = null;
  for (let i = 0; i < 50; i += 1) {
    /** @type {import("light-my-request").Response} */ const res = await app.inject({ url: `${url}${url.includes('?') ? '&' : '?'}limit=1${cursor ? `&cursor=${cursor}` : ''}`, headers: bearer(READ_KEY) });
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    items.push(...body.items);
    cursor = body.nextCursor;
    if (cursor === null) return items;
    assert.match(String(cursor), /^[A-Za-z0-9_-]+$/);
  }
  throw new Error('paging did not end');
}

for (const backend of ['sqlite', 'memory']) {
  test(`regression (${backend}): policies, top and overrides page with opaque cursors; bad cursors are 400 INVALID_CURSOR`, async (t) => {
    const { app } = await buildApp({ COUNTER_BACKEND: backend });
    t.after(() => app.close());
    for (const name of ['c-pol', 'a-pol', 'b-pol']) {
      assert.equal((await app.inject({ method: 'POST', url: '/v1/policies', headers: bearer(WRITE_KEY), payload: { name, limits: [{ window: 60, limit: 100 }] } })).statusCode, 201);
    }
    assert.equal((await app.inject({ method: 'POST', url: '/v1/policies', headers: bearer(WRITE_KEY), payload: { name: 'bucket', algorithm: 'token_bucket', capacity: 10, refillPerSec: 0.001 } })).statusCode, 201);
    assert.deepEqual((await all(app, '/v1/policies')).map((p) => p.name), ['a-pol', 'b-pol', 'bucket', 'c-pol'], 'every policy once, by name');
    const first = json(await app.inject({ url: '/v1/policies', headers: bearer(READ_KEY) }));
    assert.deepEqual([first.items.length, first.nextCursor], [4, null], 'default limit 50');

    // Usage: s3 > s1 = s2 > s4 (ties ordered by subject).
    for (const [subject, cost] of [['s1', 3], ['s2', 3], ['s3', 5], ['s4', 1]]) {
      assert.equal((await app.inject({ method: 'POST', url: '/v1/check', headers: bearer(CHECK_KEY), payload: { policy: 'a-pol', subject, cost } })).statusCode, 200);
      assert.equal((await app.inject({ method: 'POST', url: '/v1/check', headers: bearer(CHECK_KEY), payload: { policy: 'bucket', subject, cost } })).statusCode, 200);
    }
    assert.deepEqual((await all(app, '/v1/policies/a-pol/top')).map((i) => `${i.subject}:${i.used}`), ['s3:5', 's1:3', 's2:3', 's4:1']);
    assert.deepEqual((await all(app, '/v1/policies/bucket/top')).map((i) => i.subject), ['s3', 's1', 's2', 's4']);

    for (const subject of ['x', 'y']) {
      assert.equal((await app.inject({ method: 'PUT', url: `/v1/policies/a-pol/overrides/${subject}`, headers: bearer(WRITE_KEY), payload: { limits: [{ window: 60, limit: 5 }], note: subject } })).statusCode, 200);
    }
    assert.deepEqual((await all(app, '/v1/policies/a-pol/overrides')).map((o) => o.subject), ['x', 'y']);

    const bad = ['nope!', 'bm9wZQ', enc({ n: 1 }), enc({ s: '' })];
    const cases = { '/v1/policies': [...bad, enc({ s: 'a-pol' })], '/v1/policies/a-pol/top': [...bad, enc({ u: 'x', s: 's1' }), enc({ u: -1, s: 's1' }), enc({ s: 's1' })], '/v1/policies/a-pol/overrides': [...bad, 'x'], '/v1/policies/a-pol/blocks': bad };
    for (const [url, list] of Object.entries(cases)) {
      for (const c of list) {
        const res = await app.inject({ url: `${url}?cursor=${encodeURIComponent(c)}`, headers: bearer(READ_KEY) });
        assert.deepEqual([res.statusCode, json(res).error?.code], [400, 'INVALID_CURSOR'], `${url} ${c}`);
      }
    }
    assert.equal(json(await app.inject({ url: `/v1/policies?cursor=${enc({ u: 1, s: 'a' })}`, headers: bearer(READ_KEY) })).error.code, 'INVALID_CURSOR');
    for (const url of ['/v1/policies?limit=201', '/v1/policies/a-pol/top?limit=201', '/v1/policies?limit=0']) {
      assert.equal((await app.inject({ url, headers: bearer(READ_KEY) })).statusCode, 400, url);
    }
    assert.equal((await app.inject({ url: '/v1/policies?limit=200', headers: bearer(READ_KEY) })).statusCode, 200);
  });
}
