import { CounterBackend } from '../domain/counter-backend.js';
import { Bucket } from '../domain/bucket.js';
import { SlidingWindow } from '../domain/sliding-window.js';
import { CounterStore } from './counter-store.js';

/** @typedef {import('../domain/counter-backend.js').ResolvedCheck} ResolvedCheck */
/** @typedef {import('../types.js').Limit} Limit */

/**
 * `CounterBackend` that keeps window counters and decision totals in process memory and writes
 * them to SQLite every `flushMs` (one transaction). A check is a few Map operations, no disk
 * write, so one process takes far more checks per second than the SQLite backend.
 *
 * Atomicity: `checkAndConsume` and `release` are synchronous, and JavaScript runs them to the end
 * before any other request is handled, so the whole-batch all-or-nothing contract holds inside
 * this process.
 *
 * Trade-offs (why it is opt-in, `COUNTER_BACKEND=memory`):
 *   - One process only. Counters live in this process; a second process on the same database
 *     keeps its own counts and the effective limit doubles. Run `instances: 1`.
 *   - A crash loses at most the last `flushMs` of consumption (clients get that much extra
 *     allowance once); a clean shutdown flushes. Start-up loads the live counters back.
 */
export class MemoryCounterBackend extends CounterBackend {
  /**
   * @param {CounterStore} counters  The SQLite store used for persistence, statistics and start-up load.
   * @param {{ flushMs: number, now?: () => number, onError?: (err: unknown) => void }} o
   */
  constructor(counters, { flushMs, now = Date.now, onError = () => {} }) {
    super();
    this.counters = counters;
    this.flushMs = flushMs;
    this.now = now;
    this.onError = onError;
    /** @type {Map<string, { policy: string, subject: string, window: number, windowStart: number, count: number }>} */
    this.map = new Map();
    /** @type {Set<string>} */
    this.dirty = new Set();
    /** @type {Map<string, { policy: string, hourStart: number, allowed: number, denied: number }>} */
    this.decisions = new Map();
    /** Token and leaky bucket states by `policy\0subject`. @type {Map<string, { policy: string, subject: string, level: number, updatedAt: number, idleAt: number }>} */
    this.buckets = new Map();
    /** @type {Set<string>} */
    this.dirtyBuckets = new Set();
    /** @type {NodeJS.Timeout|null} */
    this.timer = null;
    this.flushes = 0;
    this.flushErrors = 0;
    for (const r of counters.live(now())) this.map.set(MemoryCounterBackend.#key(r.policy, r.subject, r.window, r.windowStart), r);
    for (const b of counters.liveBuckets(now())) this.buckets.set(`${b.policy}\u0000${b.subject}`, b);
  }

  /** @param {string} policy @param {string} subject @param {number} window @param {number} start */
  static #key(policy, subject, window, start) {
    return `${policy}\u0000${subject}\u0000${window}\u0000${start}`;
  }

  start() {
    this.timer = setInterval(() => this.flush(), this.flushMs);
    this.timer.unref();
    return this;
  }

  /** Stop the timer and write what is left. */
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.flush();
  }

  /** Write dirty counters and pending decision deltas to SQLite; on failure they are kept for the next try. */
  flush() {
    if (!this.dirty.size && !this.decisions.size && !this.dirtyBuckets.size) return;
    const keys = [...this.dirty];
    const rows = keys.map((k) => this.map.get(k)).filter((r) => r !== undefined);
    const bucketKeys = [...this.dirtyBuckets];
    const buckets = bucketKeys.map((k) => this.buckets.get(k)).filter((b) => b !== undefined);
    const decisions = [...this.decisions.values()];
    try {
      this.counters.flush(/** @type {any} */ (rows), decisions, /** @type {any} */ (buckets));
      for (const k of keys) this.dirty.delete(k);
      for (const k of bucketKeys) this.dirtyBuckets.delete(k);
      this.decisions.clear();
      this.flushes++;
    } catch (err) {
      this.flushErrors++;
      this.onError(err);
      this.#flushOneByOne(keys, decisions);
    }
  }

  /**
   * After a failed batch flush: write each row on its own so one bad row (a policy deleted under
   * it, a constraint) cannot hold every other counter and statistic hostage until restart. A row
   * that fails on its own with a constraint error is dropped; any other error keeps it for the next try.
   * @param {string[]} keys @param {{ policy: string, hourStart: number, allowed: number, denied: number }[]} decisions
   */
  #flushOneByOne(keys, decisions) {
    const constraint = (/** @type {unknown} */ e) => /constraint/i.test(e instanceof Error ? e.message : String(e));
    for (const k of keys) {
      const row = this.map.get(k);
      if (!row) { this.dirty.delete(k); continue; }
      try { this.counters.flush([row], []); this.dirty.delete(k); } catch (e) { if (constraint(e)) { this.map.delete(k); this.dirty.delete(k); } }
    }
    for (const [k, d] of this.decisions) {
      try { this.counters.flush([], [d]); this.decisions.delete(k); } catch (e) { if (constraint(e)) this.decisions.delete(k); }
    }
    for (const k of [...this.dirtyBuckets]) {
      const b = this.buckets.get(k);
      if (!b) { this.dirtyBuckets.delete(k); continue; }
      try { this.counters.flush([], [], [b]); this.dirtyBuckets.delete(k); } catch (e) { if (constraint(e)) { this.buckets.delete(k); this.dirtyBuckets.delete(k); } }
    }
  }

  /** @param {string} policy */
  forget(policy) {
    for (const [k, r] of this.map) if (r.policy === policy) { this.map.delete(k); this.dirty.delete(k); }
    for (const [k, d] of this.decisions) if (d.policy === policy) this.decisions.delete(k);
    for (const [k, b] of this.buckets) if (b.policy === policy) { this.buckets.delete(k); this.dirtyBuckets.delete(k); }
  }

  /** @param {string} policy @param {string} subject @param {{ level: number, updatedAt: number, idleAt?: number }} b */
  #setBucket(policy, subject, b) {
    const k = `${policy}\u0000${subject}`;
    this.buckets.set(k, { policy, subject, level: b.level, updatedAt: b.updatedAt, idleAt: b.idleAt ?? b.updatedAt });
    this.dirtyBuckets.add(k);
  }

  /** @param {string} policy @param {string} subject @param {number} window @param {number} start */
  #get(policy, subject, window, start) {
    return this.map.get(MemoryCounterBackend.#key(policy, subject, window, start))?.count ?? 0;
  }

  /** @param {string} policy @param {string} subject @param {number} window @param {number} start @param {number} delta */
  #add(policy, subject, window, start, delta) {
    const k = MemoryCounterBackend.#key(policy, subject, window, start);
    const row = this.map.get(k);
    if (row) row.count = Math.max(0, row.count + delta);
    else if (delta > 0) this.map.set(k, { policy, subject, window, windowStart: start, count: delta });
    else return;
    this.dirty.add(k);
  }

  /** @param {string} policy @param {string} subject @param {Limit} l @param {number} now */
  #pair(policy, subject, l, now) {
    const cur = SlidingWindow.start(l, now);
    return { prev: this.#get(policy, subject, l.window, cur - l.window * 1000), cur: this.#get(policy, subject, l.window, cur) };
  }

  /** @param {ResolvedCheck[]} checks @param {number} now @param {{ peek?: boolean }} [opts] */
  checkAndConsume(checks, now, { peek = false } = {}) {
    const buckets = checks.map((c) => (c.bucket ? this.buckets.get(`${c.policy}\u0000${c.subject}`) ?? null : null));
    const states = checks.map((c, i) => (c.bucket ? [Bucket.state(c.bucket, buckets[i], now, c.cost)] : c.limits.map((l) => {
      const { prev, cur } = this.#pair(c.policy, c.subject, l, now);
      return SlidingWindow.state(l, prev, cur, now, c.cost);
    })));
    const own = states.map((row) => row.every((s) => s.allowed));
    const allowed = checks.every((c, i) => c.soft || own[i]);
    if (allowed && !peek) {
      checks.forEach((c, i) => {
        if (c.soft && !own[i]) return;
        if (c.bucket) this.#setBucket(c.policy, c.subject, Bucket.apply(c.bucket, buckets[i], now, c.cost));
        else for (const l of c.limits) this.#add(c.policy, c.subject, l.window, SlidingWindow.start(l, now), c.cost);
      });
    }
    return { allowed, states };
  }

  /** @param {string} policy @param {string} subject @param {Limit[]} limits @param {number} consumedAt @param {number} cost @param {number} now @param {import('../types.js').BucketSpec|null} [bucket] */
  release(policy, subject, limits, consumedAt, cost, now, bucket = null) {
    if (bucket) {
      const next = Bucket.apply(bucket, this.buckets.get(`${policy}\u0000${subject}`) ?? null, now, -cost);
      this.#setBucket(policy, subject, next);
      return [Bucket.state(bucket, next, now, 0)];
    }
    for (const l of limits) this.#add(policy, subject, l.window, SlidingWindow.start(l, consumedAt), -cost);
    return limits.map((l) => {
      const { prev, cur } = this.#pair(policy, subject, l, now);
      return SlidingWindow.state(l, prev, cur, now, 0);
    });
  }

  /** @param {string} policy @param {string} subject */
  reset(policy, subject) {
    let n = 0;
    for (const [k, r] of this.map) if (r.policy === policy && r.subject === subject) { this.map.delete(k); this.dirty.delete(k); n++; }
    const bk = `${policy}\u0000${subject}`;
    if (this.buckets.delete(bk)) n++;
    this.dirtyBuckets.delete(bk);
    this.counters.reset(policy, subject);
    return n;
  }

  /** @param {string} policy */
  resetAll(policy) {
    let n = 0;
    for (const [k, r] of this.map) if (r.policy === policy) { this.map.delete(k); this.dirty.delete(k); n++; }
    for (const [k, b] of this.buckets) if (b.policy === policy) { this.buckets.delete(k); this.dirtyBuckets.delete(k); n++; }
    this.counters.resetAll(policy);
    return n;
  }

  /** @param {string} policy @param {import('../types.js').BucketSpec} spec @param {number} now @param {number} limit @param {{ used: number, subject: string }|null} [after] */
  topBuckets(policy, spec, now, limit, after = null) {
    const rows = [];
    for (const b of this.buckets.values()) {
      if (b.policy !== policy || b.idleAt <= now) continue;
      const level = Bucket.level(spec, b, now);
      const used = spec.kind === 'token' ? spec.capacity - level : level;
      if (used > 0 && MemoryCounterBackend.#isAfter(used, b.subject, after)) rows.push({ subject: b.subject, used });
    }
    return rows.sort((a, b) => b.used - a.used || (a.subject < b.subject ? -1 : 1)).slice(0, limit);
  }

  /** @param {string} policy @param {number} window @param {number} curStart @param {number} weight @param {number} limit @param {{ used: number, subject: string }|null} [after] */
  top(policy, window, curStart, weight, limit, after = null) {
    /** @type {Map<string, number>} */
    const used = new Map();
    const prevStart = curStart - window * 1000;
    for (const r of this.map.values()) {
      if (r.policy !== policy || r.window !== window || (r.windowStart !== curStart && r.windowStart !== prevStart)) continue;
      used.set(r.subject, (used.get(r.subject) ?? 0) + (r.windowStart === curStart ? r.count : r.count * weight));
    }
    return [...used].filter(([s, u]) => u > 0 && MemoryCounterBackend.#isAfter(u, s, after)).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, limit)
      .map(([subject, u]) => ({ subject, used: u }));
  }

  /** Ranked after the keyset position: lower usage, or the same usage and a later subject. @param {number} used @param {string} subject @param {{ used: number, subject: string }|null} after */
  static #isAfter(used, subject, after) {
    return !after || used < after.used || (used === after.used && subject > after.subject);
  }

  /** @param {string} policy @param {number} now */
  activeSubjects(policy, now) {
    const s = new Set();
    for (const r of this.map.values()) if (r.policy === policy && r.windowStart + r.window * 1000 > now) s.add(r.subject);
    for (const b of this.buckets.values()) if (b.policy === policy && b.idleAt > now) s.add(b.subject);
    return s.size;
  }

  /** @param {number} now */
  cleanup(now) {
    let n = 0;
    for (const [k, r] of this.map) if (r.windowStart + r.window * 2000 <= now) { this.map.delete(k); this.dirty.delete(k); n++; }
    for (const [k, b] of this.buckets) if (b.idleAt <= now) { this.buckets.delete(k); this.dirtyBuckets.delete(k); n++; }
    this.counters.cleanup(now);
    return n;
  }

  /** @param {string} policy @param {number} now @param {boolean} allowed */
  decide(policy, now, allowed) {
    const hourStart = Math.floor(now / CounterStore.HOUR_MS) * CounterStore.HOUR_MS;
    const k = `${policy}\u0000${hourStart}`;
    const d = this.decisions.get(k) ?? { policy, hourStart, allowed: 0, denied: 0 };
    if (allowed) d.allowed++; else d.denied++;
    this.decisions.set(k, d);
  }

  /** Statistics read SQLite after a flush, so they include the latest decisions. @param {string} policy @param {number} since */
  series(policy, since) {
    this.flush();
    return this.counters.series(policy, since);
  }

  /** @param {number} since */
  totals(since) {
    this.flush();
    return this.counters.totals(since);
  }

  /** @param {number} before */
  cleanupDecisions(before) {
    this.flush();
    return this.counters.cleanupDecisions(before);
  }

  total() {
    return this.map.size + this.buckets.size;
  }
}
