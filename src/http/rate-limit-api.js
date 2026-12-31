import { readFileSync } from 'node:fs';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { AuditClient, AuditMetrics } from '@atc-web/atc-service-core/audit';
import { createErrorHandler, jsonParser, registerInfo, registerOpenApi, registerProbes, registerRequestContext, requestOptions } from '@atc-web/atc-service-core/fastify';
import { Idempotency } from '@atc-web/atc-service-core/idempotency';
import { Cursor } from '@atc-web/atc-service-core/pagination';
import { RateLimitError } from '../domain/errors.js';
import { ApiKeyAuth } from './api-key-auth.js';
import { Schemas } from './schemas.js';
import { Views } from './views.js';
import { MemoryCounterBackend } from '../store/memory-counter-backend.js';
import { RateLimitService } from '../domain/rate-limit-service.js';

/** @typedef {import('../config.js').Config} Config */
/** @typedef {import('fastify').FastifyInstance} FastifyInstance */
/** @typedef {import('fastify').FastifyRequest} FastifyRequest */

/** HTTP surface: checks (check role), policy and override management (write), usage and statistics (read). */
export class RateLimitApi {
  static READY_CACHE_MS = 10_000;

  /** `{ n }`: the last policy name of the previous page. @param {Record<string, unknown>} p @returns {p is { n: string }} */
  static isNameCursor(p) { return typeof p.n === 'string' && p.n.length > 0 && p.n.length <= 128; }

  /** `{ s }`: the last subject of the previous page (overrides, blocks). @param {Record<string, unknown>} p @returns {p is { s: string }} */
  static isSubjectCursor(p) { return typeof p.s === 'string' && p.s.length > 0 && p.s.length <= 256; }

  /** `{ u, s }`: usage and subject of the last ranked subject of the previous page. @param {Record<string, unknown>} p @returns {p is { u: number, s: string }} */
  static isTopCursor(p) { return typeof p.u === 'number' && Number.isFinite(p.u) && p.u > 0 && RateLimitApi.isSubjectCursor(p); }

  /**
   * @param {object} deps
   * @param {Config} deps.config
   * @param {import('../domain/rate-limit-service.js').RateLimitService} deps.service
   * @param {import('../store/policy-store.js').PolicyStore} deps.policies
   * @param {import('../store/override-store.js').OverrideStore} deps.overrides
   * @param {import('../store/block-store.js').BlockStore} deps.blocks
   * @param {import('../db.js').Database} deps.db
   * @param {string} deps.version
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {import('@atc-web/atc-service-core/audit').AuditClient} [deps.audit]
   */
  constructor({ config, audit, service, policies, overrides, blocks, db, version, logger }) {
    this.blocks = blocks;
    this.config = config;
    this.audit = audit;
    this.service = service;
    this.policies = policies;
    this.overrides = overrides;
    this.db = db;
    this.version = version;
    this.logger = logger;
    this.auth = new ApiKeyAuth(config.apiKeys);
  }

  /** @returns {Promise<FastifyInstance>} */
  async build() {
    const { config } = this;
    const app = Fastify({
      ...(config.tls ? { https: { cert: readFileSync(config.tls.certPath), key: readFileSync(config.tls.keyPath), minVersion: 'TLSv1.2' } } : {}),
      ...requestOptions({ trustedProxies: config.trustedProxies, logger: this.logger, logLevel: config.logLevel }),
      bodyLimit: config.bodyLimit,
      // A subject is up to 200 characters of any script; the router measures the percent-encoded form, up to 12 characters per
      // code point. Its default of 100 refused a long or non-Latin one.
      routerOptions: { maxParamLength: Schemas.subject.maxLength * 12 },
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
    });
    registerRequestContext(app, { trustedProxies: config.trustedProxies });
    app.decorateRequest('apiKey', /** @type {any} */ (null));
    jsonParser(app);
    app.setErrorHandler(createErrorHandler(RateLimitError));
    app.addHook('onSend', AuditClient.hook(this.audit));
    app.setNotFoundHandler((_request, reply) => {
      reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } });
    });
    app.addHook('onSend', async (_request, reply) => {
      reply.header('x-content-type-options', 'nosniff');
      reply.header('cache-control', 'no-store');
    });
    // Opt-in per route (config.idempotent): repeats with the same Idempotency-Key replay the first 2xx answer.
    Idempotency.register(app, { raw: this.db.raw });
    registerProbes(app, () => this.db.ping(), { cacheMs: RateLimitApi.READY_CACHE_MS });
    registerOpenApi(app, new URL('../../openapi.yaml', import.meta.url));
    registerInfo(app, {
      service: 'atc-ratelimit',
      version: this.version,
      capabilities: ['policy-windows', 'overrides', 'usage-stats', `counters-${config.counterBackend}`, 'algorithms', 'dry-run', 'subject-blocks', 'bulk-reset'],
      schemaVersion: this.db.schemaVersion,
    });
    await app.register((api) => this.#registerV1(api), { prefix: '/v1' });
    await app.register((ops) => this.#registerMetrics(ops));
    return app;
  }


  /** @param {FastifyInstance} api */
  async #registerV1(api) {
    api.addHook('onRequest', this.auth.hook);
    await api.register(rateLimit, {
      max: this.config.rateLimitMax,
      timeWindow: '1 minute',
      keyGenerator: (request) => request.apiKey.id,
      errorResponseBuilder: (_request, context) => Object.assign(new Error(`rate limit exceeded, retry in ${context.after}`), { statusCode: 429, code: 'RATE_LIMITED' }),
    });
    const s = this.service;
    const check = { preValidation: ApiKeyAuth.require('check') };
    const read = { preValidation: ApiKeyAuth.require('read') };
    const write = { preValidation: ApiKeyAuth.require('write') };
    const name = (/** @type {FastifyRequest} */ r) => { const n = /** @type {{ name: string }} */ (r.params).name; ApiKeyAuth.assertPolicy(r.apiKey, n); return n; };
    const subject = (/** @type {FastifyRequest} */ r) => /** @type {{ subject: string }} */ (r.params).subject;
    const query = (/** @type {FastifyRequest} */ r) => /** @type {Record<string, string|undefined>} */ (r.query);
    const visible = (/** @type {FastifyRequest} */ r) => { const scope = r.apiKey.policies; return this.policies.all().filter((p) => !scope || scope.includes(p.name)); };
    /** The totals query covers every policy: one per request, however many are shown. */
    const views = (/** @type {import('../types.js').PolicyRow[]} */ rows) => {
      const totals = s.totals24h();
      return rows.map((p) => {
        const t = totals.get(p.name);
        return Views.policy(p, { overrides: this.overrides.count(p.name), blocks: this.blocks.count(p.name, s.now()), subjects: s.activeSubjects(p.name), allowed: t?.allowed, denied: t?.denied });
      });
    };
    const view = (/** @type {import('../types.js').PolicyRow} */ p) => views([p])[0];

    // ---- checks
    api.post('/check', { ...check, schema: { body: Schemas.check } }, async (request) => {
      const b = /** @type {{ policy: string, subject: string, cost?: number, peek?: boolean }} */ (request.body);
      ApiKeyAuth.assertPolicy(request.apiKey, b.policy);
      return Views.decision(s.check(b, { peek: b.peek }));
    });
    api.post('/check/batch', { ...check, schema: { body: Schemas.checkBatchBounded(this.config.maxBatch) } }, async (request) => {
      const b = /** @type {{ checks: import('../types.js').CheckInput[], peek?: boolean }} */ (request.body);
      for (const c of b.checks) ApiKeyAuth.assertPolicy(request.apiKey, c.policy);
      const r = s.checkMany(b.checks, { peek: b.peek });
      return { allowed: r.allowed, results: r.results.map(Views.decision) };
    });
    api.post('/release', { ...check, schema: { body: Schemas.release } }, async (request) => {
      const b = /** @type {{ policy: string, subject: string, cost?: number, consumedAt?: string }} */ (request.body);
      ApiKeyAuth.assertPolicy(request.apiKey, b.policy);
      return Views.decision(s.release(b));
    });

    // ---- policies
    api.post('/policies', { config: { idempotent: true, audit: AuditClient.route('atc-ratelimit.policy.create', (_r, b) => ({ type: 'policy', id: b.policy.name })) }, ...write, schema: { body: Schemas.createPolicy } }, async (request, reply) => {
      const b = /** @type {{ name: string, limits?: unknown, description?: string }} */ (request.body);
      ApiKeyAuth.assertPolicy(request.apiKey, b.name);
      const row = s.createPolicy(b, request.apiKey.id);
      reply.header('location', `/v1/policies/${row.name}`);
      return reply.code(201).send({ policy: view(row) });
    });
    api.get('/policies', { ...read, schema: { querystring: Schemas.policiesQuery } }, async (request) => {
      const q = query(request);
      const limit = Number(q.limit ?? 50);
      const after = q.cursor ? Cursor.decode(String(q.cursor), RateLimitApi.isNameCursor).n : '';
      const rows = visible(request).filter((p) => p.name > after).sort((a, b) => (a.name < b.name ? -1 : 1)).slice(0, limit + 1);
      const page = rows.slice(0, limit);
      return { items: views(page), nextCursor: rows.length > limit ? Cursor.encode({ n: page[page.length - 1].name }) : null };
    });
    api.get('/policies/:name', { ...read, schema: { params: Schemas.nameParams } }, async (request) => ({ policy: view(s.getPolicy(name(request))) }));
    api.patch('/policies/:name', { config: { audit: AuditClient.route('atc-ratelimit.policy.update', (r) => ({ type: 'policy', id: /** @type {any} */ (r.params).name }), (r) => ({ patch: r.body })) }, ...write, schema: { params: Schemas.nameParams, body: Schemas.patchPolicy } }, async (request) => ({ policy: view(s.updatePolicy(name(request), /** @type {any} */ (request.body))) }));
    api.delete('/policies/:name', { config: { audit: AuditClient.route('atc-ratelimit.policy.delete', (r) => ({ type: 'policy', id: /** @type {any} */ (r.params).name })) }, ...write, schema: { params: Schemas.nameParams } }, async (request, reply) => { s.removePolicy(name(request)); return reply.code(204).send(); });
    api.get('/policies/:name/stats', { ...read, schema: { params: Schemas.nameParams, querystring: Schemas.statsQuery } }, async (request) => {
      const r = s.stats(name(request), Number(query(request).hours ?? 24));
      return { ...r, series: r.series.map((x) => ({ hour: Views.iso(x.hourStart), allowed: x.allowed, denied: x.denied })) };
    });
    api.get('/policies/:name/top', { ...read, schema: { params: Schemas.nameParams, querystring: Schemas.topQuery } }, async (request) => {
      const q = query(request);
      const after = q.cursor ? Cursor.decode(String(q.cursor), RateLimitApi.isTopCursor) : null;
      const { next, ...r } = s.top(name(request), q.window ? Number(q.window) : undefined, Number(q.limit ?? 50), after ? { used: after.u, subject: after.s } : null);
      return { ...r, nextCursor: next ? Cursor.encode({ u: next.used, s: next.subject }) : null };
    });

    // ---- overrides
    api.get('/policies/:name/overrides', { ...read, schema: { params: Schemas.nameParams, querystring: Schemas.pageQuery } }, async (request) => {
      const q = query(request);
      const n = name(request);
      s.getPolicy(n);
      const limit = Number(q.limit ?? 50);
      const after = q.cursor ? Cursor.decode(String(q.cursor), RateLimitApi.isSubjectCursor).s : '';
      const rows = this.overrides.list(n, limit + 1, after);
      const page = rows.slice(0, limit);
      return { items: page.map((o) => Views.override(o, s.now())), total: this.overrides.count(n), nextCursor: rows.length > limit ? Cursor.encode({ s: page[page.length - 1].subject }) : null };
    });
    api.put('/policies/:name/overrides/:subject', { config: { audit: AuditClient.route('atc-ratelimit.override.set', (r) => ({ type: 'subject', id: /** @type {any} */ (r.params).subject }), (r) => ({ policy: /** @type {any} */ (r.params).name, ...(/** @type {object} */ (r.body ?? {})) })) }, ...write, schema: { params: Schemas.subjectParams, body: Schemas.override } }, async (request) => ({ override: Views.override(s.setOverride(name(request), subject(request), /** @type {any} */ (request.body), request.apiKey.id), s.now()) }));
    api.delete('/policies/:name/overrides/:subject', { config: { audit: AuditClient.route('atc-ratelimit.override.delete', (r) => ({ type: 'subject', id: /** @type {any} */ (r.params).subject }), (r) => ({ policy: /** @type {any} */ (r.params).name })) }, ...write, schema: { params: Schemas.subjectParams } }, async (request, reply) => { s.removeOverride(name(request), subject(request)); return reply.code(204).send(); });

    // ---- subjects
    api.get('/policies/:name/subjects/:subject', { ...read, schema: { params: Schemas.subjectParams } }, async (request) => {
      const r = s.usage(name(request), subject(request));
      return { usage: Views.decision(r.decision), override: r.override ? Views.override(r.override, s.now()) : null, block: r.block ? Views.block(r.block, s.now()) : null };
    });
    // Bulk reset: `subjects` (write) or `all` (admin). Both checks run before validation, so an
    // oversized list is 413 and a non-admin `all` is 403 whatever else the body says.
    const resetGuard = async (/** @type {FastifyRequest} */ request) => {
      const b = /** @type {{ subjects?: unknown, all?: unknown }|null} */ (request.body);
      if (b && b.all === true && request.apiKey.role !== 'admin') throw new RateLimitError('FORBIDDEN', 'resetting every subject needs an admin key');
      if (b && Array.isArray(b.subjects) && b.subjects.length > RateLimitService.MAX_RESET_SUBJECTS) throw new RateLimitError('BATCH_TOO_LARGE', `at most ${RateLimitService.MAX_RESET_SUBJECTS} subjects per reset`);
    };
    api.post('/policies/:name/subjects/reset', { config: { audit: AuditClient.route('atc-ratelimit.subject.reset_bulk', (r) => ({ type: 'policy', id: /** @type {any} */ (r.params).name }), (r, b) => ({ all: /** @type {any} */ (r.body)?.all === true, subjects: b?.subjects, removed: b?.removed })) }, preValidation: [ApiKeyAuth.require('write'), resetGuard], schema: { params: Schemas.nameParams, body: Schemas.resetSubjects } }, async (request) => s.resetMany(name(request), /** @type {{ subjects?: string[], all?: boolean }} */ (request.body)));

    // ---- blocks
    api.post('/policies/:name/blocks', { config: { audit: AuditClient.route('atc-ratelimit.block.create', (r) => ({ type: 'subject', id: /** @type {any} */ (r.body)?.subject }), (r) => ({ policy: /** @type {any} */ (r.params).name, reason: /** @type {any} */ (r.body)?.reason, expiresAt: /** @type {any} */ (r.body)?.expiresAt ?? null })) }, ...write, schema: { params: Schemas.nameParams, body: Schemas.block } }, async (request, reply) => {
      const n = name(request);
      const r = s.setBlock(n, /** @type {{ subject: string, reason?: string, expiresAt?: string|null }} */ (request.body), request.apiKey.id);
      if (r.created) reply.header('location', `/v1/policies/${n}/blocks/${encodeURIComponent(r.block.subject)}`);
      return reply.code(r.created ? 201 : 200).send({ block: Views.block(r.block, s.now()) });
    });
    api.get('/policies/:name/blocks', { ...read, schema: { params: Schemas.nameParams, querystring: Schemas.pageQuery } }, async (request) => {
      const q = query(request);
      const n = name(request);
      s.getPolicy(n);
      const limit = Number(q.limit ?? 50);
      const after = q.cursor ? Cursor.decode(String(q.cursor), RateLimitApi.isSubjectCursor).s : '';
      const rows = this.blocks.list(n, limit + 1, after);
      const page = rows.slice(0, limit);
      return { items: page.map((b) => Views.block(b, s.now())), total: this.blocks.count(n, s.now()), nextCursor: rows.length > limit ? Cursor.encode({ s: page[page.length - 1].subject }) : null };
    });
    api.delete('/policies/:name/blocks/:subject', { config: { audit: AuditClient.route('atc-ratelimit.block.delete', (r) => ({ type: 'subject', id: /** @type {any} */ (r.params).subject }), (r) => ({ policy: /** @type {any} */ (r.params).name })) }, ...write, schema: { params: Schemas.subjectParams } }, async (request, reply) => { s.removeBlock(name(request), subject(request)); return reply.code(204).send(); });
    api.delete('/policies/:name/subjects/:subject/usage', { config: { audit: AuditClient.route('atc-ratelimit.subject.reset', (r) => ({ type: 'subject', id: /** @type {any} */ (r.params).subject }), (r, b) => ({ policy: /** @type {any} */ (r.params).name, removed: b?.removed })) }, ...write, schema: { params: Schemas.subjectParams } }, async (request) => ({ removed: s.resetUsage(name(request), subject(request)) }));

    api.get('/stats', read, async (request) => {
      const items = views(visible(request));
      return { policies: items.length, last24h: { allowed: items.reduce((a, p) => a + p.last24h.allowed, 0), denied: items.reduce((a, p) => a + p.last24h.denied, 0) }, counters: s.counterTotal(), backend: this.config.counterBackend, dbBytes: this.db.sizeBytes(), items: items.map((p) => ({ name: p.name, limits: p.limits, overrides: p.overrides, activeSubjects: p.activeSubjects, last24h: p.last24h })) };
    });
  }

  /** @param {FastifyInstance} ops */
  #registerMetrics(ops) {
    ops.addHook('onRequest', this.auth.hook);
    ops.get('/metrics', { logLevel: 'warn', preValidation: ApiKeyAuth.require('read') }, async (_request, reply) => {
      const all = this.policies.all();
      const tally = this.service.tally;
      reply.type('text/plain; version=0.0.4; charset=utf-8');
      return [
        '# HELP ratelimit_policies Policies.',
        '# TYPE ratelimit_policies gauge',
        `ratelimit_policies ${all.length}`,
        '# HELP ratelimit_decisions_total Checks since process start, per policy and decision.',
        '# TYPE ratelimit_decisions_total counter',
        ...all.flatMap((p) => [`ratelimit_decisions_total{policy="${p.name}",decision="allowed"} ${tally.get(p.name)?.allowed ?? 0}`, `ratelimit_decisions_total{policy="${p.name}",decision="denied"} ${tally.get(p.name)?.denied ?? 0}`]),
        '# HELP ratelimit_dry_run_denials_total Checks a dry-run policy would have denied, since process start.',
        '# TYPE ratelimit_dry_run_denials_total counter',
        ...all.filter((p) => Number(p.dry_run) === 1 || this.service.dryRunDenials.has(p.name)).map((p) => `ratelimit_dry_run_denials_total{policy="${p.name}"} ${this.service.dryRunDenials.get(p.name) ?? 0}`),
        '# HELP ratelimit_blocked_checks_total Checks refused because the subject is blocked, since process start.',
        '# TYPE ratelimit_blocked_checks_total counter',
        ...[...this.service.blockedChecks].map(([policy, n]) => `ratelimit_blocked_checks_total{policy="${policy}"} ${n}`),
        '# HELP ratelimit_blocks Subject blocks in force, per policy.',
        '# TYPE ratelimit_blocks gauge',
        ...[...this.blocks.counts(this.service.now())].map(([policy, n]) => `ratelimit_blocks{policy="${policy}"} ${n}`),
        '# HELP ratelimit_counters Live window counters.',
        '# TYPE ratelimit_counters gauge',
        `ratelimit_counters ${this.service.counterTotal()}`,
        ...(this.service.backend instanceof MemoryCounterBackend ? [
          '# HELP ratelimit_counter_flushes_total Memory backend flushes to SQLite, by result.', '# TYPE ratelimit_counter_flushes_total counter',
          `ratelimit_counter_flushes_total{result="ok"} ${this.service.backend.flushes}`, `ratelimit_counter_flushes_total{result="error"} ${this.service.backend.flushErrors}`,
          '# HELP ratelimit_counter_unflushed Counters changed since the last flush (lost on a crash).', '# TYPE ratelimit_counter_unflushed gauge', `ratelimit_counter_unflushed ${this.service.backend.dirty.size}`,
        ] : []),
        '# HELP ratelimit_db_bytes Database size.',
        '# TYPE ratelimit_db_bytes gauge',
        `ratelimit_db_bytes ${this.db.sizeBytes()}`,
        ...AuditMetrics.lines(this.audit),
        '# HELP ratelimit_process_uptime_seconds Process uptime.',
        '# TYPE ratelimit_process_uptime_seconds gauge',
        `ratelimit_process_uptime_seconds ${process.uptime().toFixed(0)}`,
        '',
      ].join('\n');
    });
  }
}
