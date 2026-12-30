import { RateLimitError } from './errors.js';
import { Limits } from './limits.js';
import { PolicySpec } from './policy-spec.js';
import { SlidingWindow } from './sliding-window.js';

/** @typedef {import('../types.js').CheckInput} CheckInput */
/** @typedef {import('../types.js').ReleaseInput} ReleaseInput */
/** @typedef {import('../types.js').Decision} Decision */
/** @typedef {import('../types.js').Limit} Limit */
/** @typedef {import('../types.js').LimitState} LimitState */
/** @typedef {import('../types.js').PolicyRow} PolicyRow */
/** @typedef {import('../types.js').OverrideRow} OverrideRow */
/** @typedef {import('./counter-backend.js').CounterBackend} CounterBackend */

/**
 * Policies, overrides and the check itself. Every check is one atomic call into the
 * `CounterBackend`: the states of all windows are read, and counters are incremented only when
 * every window allows the cost, so a denied request never consumes anything (see
 * `counter-backend.js` for the exact atomicity contract this depends on).
 *
 * This service knows nothing about SQLite, transactions, or SQL: policy/override lookup and cost
 * validation are pure domain logic, and every counter read/write goes through the injected
 * `backend`: `SqliteCounterBackend` (default) or `MemoryCounterBackend` (`COUNTER_BACKEND=memory`).
 *
 * Clock model: every instant this service reasons about — `now()`, override expiry, window
 * selection — comes from the injected `now` function (real wall clock in production, an
 * injectable point in tests). There is no monotonic clock here: window boundaries are computed
 * from `floor(now / windowMs) * windowMs`, so they must stay anchored to wall-clock epoch
 * multiples that a Redis or a second instance would compute the same way; a monotonic clock (which
 * has no fixed relationship to epoch time and can restart from an arbitrary offset on process
 * restart) would make that anchoring meaningless. Consequences of an unreliable wall clock are the
 * same ones any epoch-window rate limiter has: if the clock jumps backward, a check can land in an
 * already-used window and read stale prev/cur counts (never negative, never denies more than the
 * limit allows — cleanup simply treats the "future" rows it already wrote as not yet expired); if
 * it jumps forward, in-flight windows are skipped over and their counts age out via `cleanup()`
 * like any other expired window. No special-casing is done for either case — see `docs/READINESS.md`
 * for the operational recommendation (NTP-synced hosts; clock skew between callers is irrelevant,
 * only the ratelimit process's own clock matters, since it alone decides window membership).
 */
export class RateLimitService {
  /** Tolerated clock difference between a caller's `consumedAt` and this service's clock. */
  static CLOCK_SKEW_MS = 5_000;

  /**
   * @param {object} deps
   * @param {CounterBackend} deps.backend
   * @param {import('../store/policy-store.js').PolicyStore} deps.policies
   * @param {import('../store/override-store.js').OverrideStore} deps.overrides
   * @param {import('../store/block-store.js').BlockStore} deps.blocks
   * @param {{ maxLimits: number, maxWindowSec: number, maxCost: number, maxBatch: number, statsRetentionDays: number }} deps.options
   * @param {() => number} [deps.now]
   */
  constructor({ backend, policies, overrides, blocks, options, now = Date.now }) {
    this.backend = backend;
    this.policies = policies;
    this.overrides = overrides;
    this.blocks = blocks;
    this.options = options;
    this.now = now;
    /** Decisions since process start, per policy. @type {Map<string, { allowed: number, denied: number }>} */
    this.tally = new Map();
    /** Checks a dry-run policy would have denied, since process start. @type {Map<string, number>} */
    this.dryRunDenials = new Map();
    /** Checks refused because the subject is blocked, since process start. @type {Map<string, number>} */
    this.blockedChecks = new Map();
  }

  /** Most subjects one bulk reset may name. */
  static MAX_RESET_SUBJECTS = 500;

  // ---- policies

  /**
   * @param {{ name: string, description?: string, limits?: unknown, algorithm?: string, capacity?: unknown, refillPerSec?: unknown, drainPerSec?: unknown, dryRun?: boolean }} input
   * @param {string} by
   */
  createPolicy(input, by) {
    if (this.policies.get(input.name)) throw new RateLimitError('POLICY_EXISTS', `policy "${input.name}" already exists`);
    const t = this.now();
    const spec = PolicySpec.normalize(input, this.options);
    return this.policies.insert({ name: input.name, description: input.description ?? '', ...spec, limits: JSON.stringify(spec.limits), dry_run: input.dryRun ? 1 : 0, created_by: by, created_at: t, updated_at: t });
  }

  /**
   * Create the seeded policies that do not exist yet (never changes an existing one).
   * @param {readonly { name: string, limits: unknown }[]} seeds
   * @returns {string[]} names created
   */
  seedPolicies(seeds) {
    const created = [];
    for (const seed of seeds) {
      if (this.policies.get(seed.name)) continue;
      this.createPolicy({ name: seed.name, description: 'created from POLICY_SEEDS', limits: seed.limits }, 'POLICY_SEEDS');
      created.push(seed.name);
    }
    return created;
  }

  /** @param {string} name */
  getPolicy(name) {
    return this.policies.require(name);
  }

  /**
   * Change a policy. Fields of the same algorithm merge with the current ones; switching the
   * algorithm needs the complete new definition and forgets the policy's counters and overrides,
   * which describe the old algorithm.
   * @param {string} name
   * @param {{ description?: string, limits?: unknown, algorithm?: string, capacity?: unknown, refillPerSec?: unknown, drainPerSec?: unknown, dryRun?: boolean }} patch
   */
  updatePolicy(name, patch) {
    const row = this.policies.require(name);
    const touchesSpec = ['algorithm', 'limits', 'capacity', 'refillPerSec', 'drainPerSec'].some((k) => /** @type {Record<string, unknown>} */ (patch)[k] !== undefined);
    let spec = { algorithm: row.algorithm, limits: Limits.parse(row.limits), capacity: row.capacity, refill_per_sec: row.refill_per_sec, drain_per_sec: row.drain_per_sec };
    const switching = patch.algorithm !== undefined && patch.algorithm !== row.algorithm;
    if (touchesSpec) {
      /** @type {{ algorithm?: string, limits?: unknown, capacity?: unknown, refillPerSec?: unknown, drainPerSec?: unknown }} */
      const merged = switching ? { algorithm: patch.algorithm, limits: patch.limits, capacity: patch.capacity, refillPerSec: patch.refillPerSec, drainPerSec: patch.drainPerSec } : {
        algorithm: row.algorithm,
        limits: row.algorithm === 'sliding' ? (patch.limits ?? spec.limits) : patch.limits,
        capacity: row.algorithm === 'sliding' ? patch.capacity : (patch.capacity ?? row.capacity),
        refillPerSec: row.algorithm === 'token_bucket' ? (patch.refillPerSec ?? row.refill_per_sec) : patch.refillPerSec,
        drainPerSec: row.algorithm === 'leaky_bucket' ? (patch.drainPerSec ?? row.drain_per_sec) : patch.drainPerSec,
      };
      spec = PolicySpec.normalize(merged, this.options);
    }
    const updated = this.policies.update({
      ...row,
      ...spec,
      description: patch.description ?? row.description,
      limits: JSON.stringify(spec.limits),
      dry_run: patch.dryRun === undefined ? row.dry_run : (patch.dryRun ? 1 : 0),
      updated_at: this.now(),
    });
    if (switching) {
      this.backend.resetAll(name);
      this.overrides.deleteForPolicy(name);
    }
    return updated;
  }

  /** Delete a policy with its overrides, counters and statistics. @param {string} name */
  removePolicy(name) {
    this.policies.require(name);
    this.backend.forget(name);
    this.policies.delete(name);
    this.tally.delete(name);
    this.dryRunDenials.delete(name);
    this.blockedChecks.delete(name);
  }

  // ---- overrides

  /**
   * @param {string} policy
   * @param {string} subject
   * @param {{ limits?: unknown, capacity?: unknown, refillPerSec?: unknown, drainPerSec?: unknown, note?: string, expiresAt?: string|null }} input
   * @param {string} by
   */
  setOverride(policy, subject, input, by) {
    const row = this.policies.require(policy);
    const t = this.now();
    let expires = null;
    if (input.expiresAt) {
      expires = Date.parse(input.expiresAt);
      if (Number.isNaN(expires)) throw new RateLimitError('INVALID_LIMITS', 'expiresAt must be an ISO 8601 date');
      if (expires <= t) throw new RateLimitError('INVALID_LIMITS', 'expiresAt must be in the future');
    }
    return this.overrides.upsert({ policy, subject, limits: PolicySpec.overrideJson(row, input, this.options), note: input.note ?? '', expires_at: expires, created_by: by, created_at: t, updated_at: t });
  }

  // ---- blocks

  /**
   * Block a subject: its checks are refused (`reason: 'blocked'`) without counting until the block
   * is removed or expires. Setting it again replaces reason and expiry.
   * @param {string} policy
   * @param {{ subject: string, reason?: string, expiresAt?: string|null }} input
   * @param {string} by
   * @returns {{ block: import('../types.js').BlockRow, created: boolean }}
   */
  setBlock(policy, input, by) {
    this.policies.require(policy);
    const t = this.now();
    let expires = null;
    if (input.expiresAt) {
      expires = Date.parse(input.expiresAt);
      if (Number.isNaN(expires)) throw new RateLimitError('INVALID_BLOCK', 'expiresAt must be an ISO 8601 date');
      if (expires <= t) throw new RateLimitError('INVALID_BLOCK', 'expiresAt must be in the future');
    }
    const created = !this.blocks.active(policy, input.subject, t);
    return { block: this.blocks.upsert({ policy, subject: input.subject, reason: input.reason ?? '', expires_at: expires, created_by: by, created_at: t }), created };
  }

  /** @param {string} policy @param {string} subject */
  removeBlock(policy, subject) {
    this.policies.require(policy);
    if (!this.blocks.delete(policy, subject)) throw new RateLimitError('BLOCK_NOT_FOUND', `"${subject}" is not blocked in policy "${policy}"`);
  }

  /** @param {string} policy @param {string} subject */
  removeOverride(policy, subject) {
    this.policies.require(policy);
    if (!this.overrides.delete(policy, subject)) throw new RateLimitError('OVERRIDE_NOT_FOUND', `no override for "${subject}" in policy "${policy}"`);
  }

  // ---- checks

  /**
   * Check and, unless `peek`, consume `cost` units for one subject.
   * @param {CheckInput} input
   * @param {{ peek?: boolean }} [opts]
   * @returns {Decision}
   */
  check(input, opts = {}) {
    return this.checkMany([input], opts).results[0];
  }

  /**
   * Several checks as one unit: counters move only when every check allows its cost. The
   * all-or-nothing guarantee is the backend's, not this method's — see
   * `CounterBackend.checkAndConsume`'s atomicity contract.
   * @param {CheckInput[]} inputs
   * @param {{ peek?: boolean }} [opts]
   * @returns {{ allowed: boolean, results: Decision[] }}
   */
  checkMany(inputs, { peek = false } = {}) {
    if (inputs.length > this.options.maxBatch) throw new RateLimitError('BATCH_TOO_LARGE', `at most ${this.options.maxBatch} checks per request`);
    const seen = new Set();
    for (const c of inputs) {
      const key = `${c.policy}\n${c.subject}`;
      if (seen.has(key)) throw new RateLimitError('DUPLICATE_CHECK', `subject "${c.subject}" appears twice for policy "${c.policy}"`);
      seen.add(key);
      const cost = c.cost ?? 1;
      if (!Number.isInteger(cost) || cost < 0 || cost > this.options.maxCost) throw new RateLimitError('COST_TOO_HIGH', `cost must be an integer between 0 and ${this.options.maxCost}`);
    }
    const now = this.now();
    // Policy/override/block resolution and cost-vs-limit validation are pure domain logic: they need
    // no counter read, so they run before the one call into the backend, not inside its atomic unit.
    const resolved = inputs.map((c) => {
      const row = this.policies.require(c.policy);
      const cost = c.cost ?? 1;
      const { limits, bucket, source } = this.#effective(row, c.subject, now);
      if (bucket && bucket.capacity > 0 && cost > bucket.capacity) throw new RateLimitError('COST_TOO_HIGH', `cost ${cost} can never fit the capacity ${bucket.capacity} of policy "${row.name}"`);
      for (const l of limits) if (l.limit > 0 && cost > l.limit) throw new RateLimitError('COST_TOO_HIGH', `cost ${cost} can never fit the ${Limits.label(l)} window of policy "${row.name}"`);
      return { policy: row.name, subject: c.subject, cost, limits, bucket, source, algorithm: row.algorithm, soft: row.dry_run === 1, block: this.blocks.active(row.name, c.subject, now) ?? null };
    });
    const backendChecks = resolved.map(({ policy, subject, cost, limits, bucket, soft }) => ({ policy, subject, cost, limits, bucket, soft }));

    // A blocked subject is refused without counting, dry-run or not (a block is an explicit operator
    // decision), and takes its whole batch with it, like any denial.
    if (resolved.some((r) => r.block)) {
      const { states } = this.backend.checkAndConsume(backendChecks, now, { peek: true });
      const waits = resolved.filter((r) => r.block).map((r) => (r.block?.expires_at === null ? null : Math.max(1, Math.ceil((Number(r.block?.expires_at) - now) / 1000))));
      const retryAfter = waits.includes(null) ? null : Math.max(...waits.map((w) => /** @type {number} */ (w)));
      const results = resolved.map((r, i) => ({ ...this.#toDecision(r, states[i], now), allowed: false, wouldDeny: true, reason: /** @type {const} */ ('blocked'), blocked: r.block !== null || this.#toDecision(r, states[i], now).blocked, retryAfter }));
      if (!peek) {
        for (const r of resolved) {
          this.backend.decide(r.policy, now, false);
          this.#count(r.policy, false);
          if (r.block) this.blockedChecks.set(r.policy, (this.blockedChecks.get(r.policy) ?? 0) + 1);
        }
      }
      return { allowed: false, results };
    }

    const { allowed, states } = this.backend.checkAndConsume(backendChecks, now, { peek });
    const decisions = resolved.map((r, i) => this.#toDecision(r, states[i], now));
    if (!peek) {
      decisions.forEach((d, i) => {
        this.backend.decide(resolved[i].policy, now, allowed);
        this.#count(resolved[i].policy, allowed);
        if (d.dryRun && d.wouldDeny) this.dryRunDenials.set(d.policy, (this.dryRunDenials.get(d.policy) ?? 0) + 1);
      });
    }
    if (allowed || peek) return { allowed, results: decisions };
    // Denied as a whole: nothing was consumed, so each entry reports the state as it stands (not the
    // post-cost figures of a consumption that never happened) and the wait after which the whole
    // batch may be retried; `null` when a blocked subject means it never can.
    const { states: current } = this.backend.checkAndConsume(resolved.map((r) => ({ policy: r.policy, subject: r.subject, cost: 0, limits: r.limits, bucket: r.bucket })), now, { peek: true });
    const waits = decisions.filter((d) => !d.allowed).map((d) => d.retryAfter);
    const retryAfter = waits.includes(null) ? null : Math.max(0, ...waits.map((w) => /** @type {number} */ (w)));
    const results = resolved.map((r, i) => {
      const d = this.#toDecision(r, current[i], now);
      return { ...d, allowed: false, retryAfter, limits: decisions[i].limits, wouldDeny: decisions[i].wouldDeny, reason: /** @type {'blocked'|'limited'} */ (d.blocked ? 'blocked' : 'limited') };
    });
    return { allowed, results };
  }

  /**
   * Give back units consumed by an earlier check (an operation that failed after the check).
   *
   * `consumedAt` (default `now`) is the window-selection fix from Stage 5: the release decrements
   * the window that was actually consumed, not whichever window `now` happens to be in — pass back
   * the `consumedAt` a check's `Decision` returned to release the right window even after it has
   * rolled over. A caller that omits it keeps the pre-fix behavior (targets the current window),
   * which is correct by construction when the release happens inside the same window it consumed.
   * @param {ReleaseInput} input
   * @returns {Decision} State after the release, evaluated at `now`.
   */
  release(input) {
    const cost = input.cost ?? 1;
    if (!Number.isInteger(cost) || cost < 1 || cost > this.options.maxCost) throw new RateLimitError('COST_TOO_HIGH', `cost must be an integer between 1 and ${this.options.maxCost}`);
    const now = this.now();
    let consumedAt = now;
    if (input.consumedAt !== undefined) {
      consumedAt = Date.parse(input.consumedAt);
      if (Number.isNaN(consumedAt)) throw new RateLimitError('INVALID_CONSUMED_AT', 'consumedAt must be an ISO 8601 date');
    }
    const row = this.policies.require(input.policy);
    const { limits, bucket, source } = this.#effective(row, input.subject, now);
    if (consumedAt > now + RateLimitService.CLOCK_SKEW_MS) throw new RateLimitError('INVALID_CONSUMED_AT', 'consumedAt must lie within the last two spans of the longest window and not in the future');
    // A release can only credit a window that can still matter: anything older than two spans of the
    // longest window is gone from every sliding computation. A bucket has no windows: the units go
    // back into it now, whatever consumedAt says.
    if (!bucket) {
      const span = Math.max(...limits.map((l) => l.window)) * 1000;
      if (consumedAt < now - 2 * span) throw new RateLimitError('INVALID_CONSUMED_AT', 'consumedAt must lie within the last two spans of the longest window and not in the future');
    }
    const states = this.backend.release(row.name, input.subject, limits, consumedAt, cost, now, bucket);
    return this.#toDecision({ policy: row.name, subject: input.subject, cost: 0, limits, bucket, source, algorithm: row.algorithm, soft: row.dry_run === 1 }, states, now);
  }

  /**
   * Current state of a subject without consuming: `remaining` is what is left right now.
   * @param {string} policy
   * @param {string} subject
   */
  usage(policy, subject) {
    const row = this.policies.require(policy);
    const now = this.now();
    const { limits, bucket, source } = this.#effective(row, subject, now);
    const { states } = this.backend.checkAndConsume([{ policy: row.name, subject, cost: 0, limits, bucket }], now, { peek: true });
    const block = this.blocks.active(policy, subject, now) ?? null;
    const d = this.#toDecision({ policy: row.name, subject, cost: 0, limits, bucket, source, algorithm: row.algorithm, soft: row.dry_run === 1 }, states[0], now);
    return { decision: block ? { ...d, allowed: false, blocked: true, reason: /** @type {const} */ ('blocked'), retryAfter: block.expires_at === null ? null : Math.max(1, Math.ceil((block.expires_at - now) / 1000)) } : d, override: this.overrides.get(policy, subject) ?? null, block };
  }

  /** Forget every counter of a subject. @param {string} policy @param {string} subject */
  resetUsage(policy, subject) {
    this.policies.require(policy);
    return this.backend.reset(policy, subject);
  }

  /**
   * Forget the counters of several subjects, or of every subject (`all`), in the backend too.
   * @param {string} policy
   * @param {{ subjects?: string[], all?: boolean }} input
   * @returns {{ removed: number, subjects: number|null }} `subjects` is null for `all`.
   */
  resetMany(policy, input) {
    this.policies.require(policy);
    if (input.all) return { removed: this.backend.resetAll(policy), subjects: null };
    const subjects = [...new Set(input.subjects ?? [])];
    if (subjects.length > RateLimitService.MAX_RESET_SUBJECTS) throw new RateLimitError('BATCH_TOO_LARGE', `at most ${RateLimitService.MAX_RESET_SUBJECTS} subjects per reset`);
    let removed = 0;
    for (const subject of subjects) removed += this.backend.reset(policy, subject);
    return { removed, subjects: subjects.length };
  }

  /**
   * One page of the subjects with the highest usage in one window of the policy, highest first (ties
   * by subject). The ranking is computed at each call, so pages are a snapshot of their own moment: a
   * subject whose usage moves between two calls can show up twice or not at all.
   * @param {string} policy
   * @param {number|undefined} window   Defaults to the policy's first (shortest) window.
   * @param {number} limit
   * @param {{ used: number, subject: string }|null} [after] The `next` position of the previous page.
   * @returns {{ window: number, limit: number, items: { subject: string, used: number }[], next: { used: number, subject: string }|null }}
   */
  top(policy, window, limit, after = null) {
    const row = this.policies.require(policy);
    const bucket = PolicySpec.bucketOf(row);
    /** @type {{ window: number, limit: number }} */ let head;
    /** @type {{ subject: string, used: number }[]} */ let rows;
    if (bucket) {
      if (window !== undefined && window !== 0) throw new RateLimitError('UNKNOWN_WINDOW', `policy "${policy}" is a ${row.algorithm}; it has no windows`);
      head = { window: 0, limit: bucket.capacity };
      rows = this.backend.topBuckets(policy, bucket, this.now(), limit + 1, after);
    } else {
      const limits = Limits.parse(row.limits);
      const l = window === undefined ? limits[0] : limits.find((x) => x.window === window);
      if (!l) throw new RateLimitError('UNKNOWN_WINDOW', `policy "${policy}" has no ${window} s window`);
      const now = this.now();
      head = { window: l.window, limit: l.limit };
      rows = this.backend.top(policy, l.window, SlidingWindow.start(l, now), SlidingWindow.weight(l, now), limit + 1, after);
    }
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return { ...head, items: page.map((r) => ({ subject: r.subject, used: Math.round(r.used * 100) / 100 })), next: rows.length > limit && last ? { used: last.used, subject: last.subject } : null };
  }

  /**
   * Hourly allowed/denied series for the last `hours` hours, gaps filled with zeros.
   * @param {string} policy
   * @param {number} hours
   */
  stats(policy, hours) {
    this.policies.require(policy);
    const H = 3_600_000;
    const end = Math.floor(this.now() / H) * H;
    const since = end - (hours - 1) * H;
    const byHour = new Map(this.backend.series(policy, since).map((r) => [r.hourStart, r]));
    const series = [];
    let allowed = 0;
    let denied = 0;
    for (let t = since; t <= end; t += H) {
      const r = byHour.get(t) ?? { hourStart: t, allowed: 0, denied: 0 };
      allowed += r.allowed;
      denied += r.denied;
      series.push({ hourStart: t, allowed: r.allowed, denied: r.denied });
    }
    return { hours, allowed, denied, series };
  }

  /** Totals per policy over the last 24 hours. */
  totals24h() {
    return this.backend.totals(Math.floor(this.now() / 3_600_000) * 3_600_000 - 23 * 3_600_000);
  }

  /** Distinct subjects with a live window. @param {string} policy @param {number} [now] */
  activeSubjects(policy, now = this.now()) {
    return this.backend.activeSubjects(policy, now);
  }

  /** Live counter rows across every policy — a cheap size signal for `/stats` and `/metrics`. */
  counterTotal() {
    return this.backend.total();
  }

  /**
   * Remove stale counters, expired overrides and old statistics.
   *
   * Each of the three is its own atomic operation (a single SQL statement in
   * `SqliteCounterBackend`/`OverrideStore`), but — unlike before Stage 5 — the three no longer run
   * inside one shared transaction: overrides live in a different store than the counter backend,
   * and a swappable `CounterBackend` (a future Redis one, say) cannot share a transaction with a
   * SQL store it knows nothing about. If one step throws after another has committed, cleanup is
   * partial for this run; `CleanupWorker` catches and logs the error and tries again next interval,
   * and every step here is naturally idempotent (re-running a cleanup that already ran removes
   * nothing new), so a partial run only delays removing already-expired rows — it never loses live
   * data or affects enforcement.
   * @param {number} [now]
   */
  cleanup(now = this.now()) {
    return {
      counters: this.backend.cleanup(now),
      overrides: this.overrides.deleteExpired(now),
      blocks: this.blocks.deleteExpired(now),
      decisions: this.backend.cleanupDecisions(now - this.options.statsRetentionDays * 86_400_000),
    };
  }

  // ---- internals

  /**
   * @param {PolicyRow} row
   * @param {string} subject
   * @param {number} now
   * @returns {{ limits: Limit[], bucket: import('../types.js').BucketSpec|null, source: 'policy'|'override' }}
   */
  #effective(row, subject, now) {
    const ov = this.overrides.active(row.name, subject, now);
    const fromOverride = ov ? PolicySpec.fromOverride(row, ov.limits) : null;
    if (fromOverride) return { ...fromOverride, source: 'override' };
    const bucket = PolicySpec.bucketOf(row);
    return { limits: bucket ? [] : Limits.parse(row.limits), bucket, source: 'policy' };
  }

  /**
   * Combine one check's backend-evaluated states into its top-level `Decision` summary. Pure: no
   * counter access, just picking the most restrictive window. A dry-run check is always allowed and
   * reports what enforcement would have said in `wouldDeny`.
   * @param {{ policy: string, subject: string, cost: number, limits: Limit[], bucket: import('../types.js').BucketSpec|null, source: 'policy'|'override', algorithm: PolicyRow['algorithm'], soft: boolean }} r
   * @param {LimitState[]} states
   * @param {number} now
   * @returns {Decision}
   */
  #toDecision(r, states, now) {
    const own = states.every((s) => s.allowed);
    // Most restrictive window: least remaining when allowed; when denied, the blocked one or the longest wait.
    const key = own
      ? states.reduce((a, s) => (s.remaining < a.remaining ? s : a))
      : states.filter((s) => !s.allowed).reduce((a, s) => (a.retryAfter === null ? a : s.retryAfter === null || s.retryAfter > a.retryAfter ? s : a));
    const blocked = r.bucket ? r.bucket.capacity === 0 : r.limits.some((l) => l.limit === 0);
    const allowed = own || r.soft;
    return {
      policy: r.policy, subject: r.subject, allowed, cost: r.cost, source: r.source, algorithm: r.algorithm, dryRun: r.soft, wouldDeny: !own,
      reason: allowed ? null : blocked ? 'blocked' : 'limited', blocked,
      limit: key.limit, remaining: key.remaining, resetAt: key.resetAt, retryAfter: allowed ? 0 : key.retryAfter, limits: states, consumedAt: now,
    };
  }

  /** @param {string} policy @param {boolean} allowed */
  #count(policy, allowed) {
    const t = this.tally.get(policy) ?? { allowed: 0, denied: 0 };
    if (allowed) t.allowed++; else t.denied++;
    this.tally.set(policy, t);
  }
}
