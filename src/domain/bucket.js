/** @typedef {import('../types.js').BucketSpec} BucketSpec */
/** @typedef {import('../types.js').BucketState} BucketState */
/** @typedef {import('../types.js').LimitState} LimitState */

/**
 * Token bucket and leaky bucket arithmetic, storage-agnostic like {@link import('./sliding-window.js').SlidingWindow}.
 *
 * - Token bucket: starts full (`capacity` tokens) and refills continuously at `rate` tokens per
 *   second up to `capacity`. A check of `cost` passes while at least `cost` tokens are left and
 *   takes them. Bursts up to `capacity`, then a steady `rate`.
 * - Leaky bucket (as a meter): starts empty and drains continuously at `rate` units per second. A
 *   check of `cost` passes while the level plus `cost` stays within `capacity` and adds it. Same
 *   long-run rate, but the burst is what the bucket can still hold.
 *
 * A stored state is `{ level, updatedAt }` (tokens left, or water level); no state means a fresh
 * bucket. Bucket states report `window: 0` in a decision's `limits` list.
 */
export class Bucket {
  /**
   * Level at `now` after refill (token) or drain (leaky).
   * @param {BucketSpec} spec
   * @param {BucketState|null|undefined} stored
   * @param {number} now
   */
  static level(spec, stored, now) {
    if (!stored) return spec.kind === 'token' ? spec.capacity : 0;
    const elapsed = Math.max(0, now - stored.updatedAt) / 1000;
    return spec.kind === 'token' ? Math.min(spec.capacity, stored.level + elapsed * spec.rate) : Math.max(0, stored.level - elapsed * spec.rate);
  }

  /**
   * @param {BucketSpec} spec
   * @param {BucketState|null|undefined} stored
   * @param {number} now
   * @param {number} cost
   * @returns {LimitState} `remaining` is what is left after this cost when allowed.
   */
  static state(spec, stored, now, cost) {
    const level = Bucket.level(spec, stored, now);
    const cap = spec.capacity;
    const token = spec.kind === 'token';
    // A zero capacity is a block: not even a zero-cost check passes it.
    const allowed = cap > 0 && (token ? level >= cost : level + cost <= cap);
    const after = allowed ? (token ? level - cost : level + cost) : level;
    const free = token ? after : cap - after;
    /** @type {number|null} */
    let retryAfter = 0;
    if (!allowed) retryAfter = cap === 0 ? null : Math.max(1, Math.ceil((token ? cost - level : level + cost - cap) / spec.rate));
    // When the bucket is back to its resting state (full of tokens, or empty of water).
    const resetAt = now + Math.ceil(((token ? cap - after : after) / spec.rate) * 1000);
    return { window: 0, limit: cap, used: Math.round((token ? cap - level : level) * 100) / 100, remaining: Math.max(0, Math.floor(free)), allowed, resetAt, retryAfter };
  }

  /**
   * State after consuming `cost` (`delta` > 0) or giving `-delta` back, clamped to the bucket.
   * @param {BucketSpec} spec
   * @param {BucketState|null|undefined} stored
   * @param {number} now
   * @param {number} delta
   * @returns {BucketState}
   */
  static apply(spec, stored, now, delta) {
    const level = Bucket.level(spec, stored, now);
    const next = spec.kind === 'token' ? Math.min(spec.capacity, Math.max(0, level - delta)) : Math.min(spec.capacity, Math.max(0, level + delta));
    return { level: next, updatedAt: now, idleAt: Bucket.idleAt(spec, next, now) };
  }

  /**
   * When a bucket left at `level` at `now` is back to its resting state, so its row can go.
   * @param {BucketSpec} spec
   * @param {number} level
   * @param {number} now
   */
  static idleAt(spec, level, now) {
    const away = spec.kind === 'token' ? spec.capacity - level : level;
    return now + Math.ceil((Math.max(0, away) / spec.rate) * 1000);
  }
}
