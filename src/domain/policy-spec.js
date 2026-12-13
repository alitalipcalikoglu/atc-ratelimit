import { RateLimitError } from './errors.js';
import { Limits } from './limits.js';

/** @typedef {import('../types.js').Limit} Limit */
/** @typedef {import('../types.js').BucketSpec} BucketSpec */
/** @typedef {import('../types.js').PolicyRow} PolicyRow */
/** @typedef {'sliding'|'token_bucket'|'leaky_bucket'} Algorithm */

/**
 * What a policy (or an override of it) counts with: sliding windows (`limits`), a token bucket
 * (`capacity`, `refillPerSec`) or a leaky bucket (`capacity`, `drainPerSec`). Validation lives here
 * so policies, overrides and seeds share one set of rules.
 */
export class PolicySpec {
  static ALGORITHMS = /** @type {readonly Algorithm[]} */ (['sliding', 'token_bucket', 'leaky_bucket']);
  static MAX_CAPACITY = 1_000_000_000;
  static MAX_RATE = 1_000_000;

  /**
   * Validated columns for a policy definition.
   * @param {{ algorithm?: string, limits?: unknown, capacity?: unknown, refillPerSec?: unknown, drainPerSec?: unknown }} input
   * @param {{ maxLimits: number, maxWindowSec: number }} bounds
   * @returns {{ algorithm: Algorithm, limits: Limit[], capacity: number|null, refill_per_sec: number|null, drain_per_sec: number|null }}
   */
  static normalize(input, bounds) {
    const algorithm = /** @type {Algorithm} */ (input.algorithm ?? 'sliding');
    if (!PolicySpec.ALGORITHMS.includes(algorithm)) throw new RateLimitError('INVALID_LIMITS', `algorithm must be one of ${PolicySpec.ALGORITHMS.join(', ')}`);
    if (algorithm === 'sliding') {
      if (input.capacity !== undefined || input.refillPerSec !== undefined || input.drainPerSec !== undefined) throw new RateLimitError('INVALID_LIMITS', 'capacity, refillPerSec and drainPerSec belong to bucket algorithms; sliding uses limits');
      return { algorithm, limits: Limits.normalize(input.limits, bounds), capacity: null, refill_per_sec: null, drain_per_sec: null };
    }
    if (input.limits !== undefined) throw new RateLimitError('INVALID_LIMITS', `${algorithm} uses capacity and a rate, not limits`);
    const rateField = algorithm === 'token_bucket' ? 'refillPerSec' : 'drainPerSec';
    const other = algorithm === 'token_bucket' ? 'drainPerSec' : 'refillPerSec';
    if (input[other] !== undefined) throw new RateLimitError('INVALID_LIMITS', `${algorithm} takes ${rateField}, not ${other}`);
    const capacity = PolicySpec.#capacity(input.capacity);
    const rate = PolicySpec.#rate(input[rateField], rateField);
    return { algorithm, limits: [], capacity, refill_per_sec: algorithm === 'token_bucket' ? rate : null, drain_per_sec: algorithm === 'leaky_bucket' ? rate : null };
  }

  /**
   * The JSON stored in `overrides.limits`: a limit list for a sliding policy, `{ capacity, rate }`
   * for a bucket policy (the rate defaults to the policy's).
   * @param {PolicyRow} policy
   * @param {{ limits?: unknown, capacity?: unknown, refillPerSec?: unknown, drainPerSec?: unknown }} input
   * @param {{ maxLimits: number, maxWindowSec: number }} bounds
   */
  static overrideJson(policy, input, bounds) {
    if (policy.algorithm === 'sliding') {
      if (input.capacity !== undefined || input.refillPerSec !== undefined || input.drainPerSec !== undefined) throw new RateLimitError('INVALID_LIMITS', `policy "${policy.name}" counts with sliding windows; an override takes limits`);
      return JSON.stringify(Limits.normalize(input.limits, bounds));
    }
    if (input.limits !== undefined) throw new RateLimitError('INVALID_LIMITS', `policy "${policy.name}" is a ${policy.algorithm}; an override takes capacity and optionally its rate`);
    const rateField = policy.algorithm === 'token_bucket' ? 'refillPerSec' : 'drainPerSec';
    const other = policy.algorithm === 'token_bucket' ? 'drainPerSec' : 'refillPerSec';
    if (input[other] !== undefined) throw new RateLimitError('INVALID_LIMITS', `${policy.algorithm} takes ${rateField}, not ${other}`);
    const base = /** @type {BucketSpec} */ (PolicySpec.bucketOf(policy));
    return JSON.stringify({ capacity: PolicySpec.#capacity(input.capacity), rate: input[rateField] === undefined ? base.rate : PolicySpec.#rate(input[rateField], rateField) });
  }

  /**
   * The bucket a policy row counts with, or null for a sliding policy.
   * @param {PolicyRow} row
   * @returns {BucketSpec|null}
   */
  static bucketOf(row) {
    if (row.algorithm === 'token_bucket') return { kind: 'token', capacity: Number(row.capacity), rate: Number(row.refill_per_sec) };
    if (row.algorithm === 'leaky_bucket') return { kind: 'leaky', capacity: Number(row.capacity), rate: Number(row.drain_per_sec) };
    return null;
  }

  /**
   * Effective counting rule from an override's stored JSON, given its policy.
   * @param {PolicyRow} row
   * @param {string} json
   * @returns {{ limits: Limit[], bucket: BucketSpec|null }|null} null when the stored shape does not fit the policy's algorithm.
   */
  static fromOverride(row, json) {
    const v = JSON.parse(json);
    const bucket = PolicySpec.bucketOf(row);
    if (Array.isArray(v)) return bucket ? null : { limits: v, bucket: null };
    if (!bucket || typeof v?.capacity !== 'number' || typeof v?.rate !== 'number') return null;
    return { limits: [], bucket: { kind: bucket.kind, capacity: v.capacity, rate: v.rate } };
  }

  /** @param {unknown} v */
  static #capacity(v) {
    if (!Number.isInteger(v) || /** @type {number} */ (v) < 0 || /** @type {number} */ (v) > PolicySpec.MAX_CAPACITY) throw new RateLimitError('INVALID_LIMITS', `capacity must be an integer between 0 and ${PolicySpec.MAX_CAPACITY}`);
    return /** @type {number} */ (v);
  }

  /** @param {unknown} v @param {string} field */
  static #rate(v, field) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > PolicySpec.MAX_RATE) throw new RateLimitError('INVALID_LIMITS', `${field} must be a number above 0 and at most ${PolicySpec.MAX_RATE}`);
    return v;
  }
}
