/**
 * Shared JSDoc typedefs for the ratelimit service. No runtime exports.
 */

/** @typedef {'check'|'read'|'write'|'readwrite'|'admin'} KeyRole */

/**
 * @typedef {object} ApiKey
 * @property {string} id
 * @property {string} secret
 * @property {KeyRole} role
 * @property {string[]|null} policies   Policies this key may touch; null = all.
 */

/**
 * Plain values accepted by the `Config` constructor.
 * @typedef {object} ConfigValues
 * @property {number} port
 * @property {string} host
 * @property {string} logLevel
 * @property {string[]} trustedProxies  Reverse proxies whose forwarding headers count (`TRUSTED_PROXIES`); [] = none.
 * @property {{ certPath: string, keyPath: string }|null} tls
 * @property {number} auditDrainMs  Budget for delivering the audit backlog at shutdown (`AUDIT_DRAIN_MS`).
 * @property {{ url: string, apiKey: string }|null} audit   Audit service to forward events to; null = off.
 * @property {number} bodyLimit
 * @property {string} dbPath
 * @property {string} [dbBackupDir]
 * @property {ApiKey[]} apiKeys
 * @property {number} rateLimitMax
 * @property {number} maxLimits
 * @property {number} maxWindowSec
 * @property {number} maxCost
 * @property {number} maxBatch
 * @property {number} cleanupIntervalSec
 * @property {'sqlite'|'memory'} counterBackend  memory: counters in process memory, flushed to SQLite every counterFlushMs; one process only.
 * @property {number} counterFlushMs
 * @property {number} statsRetentionDays
 * @property {{ name: string, limits: { limit: number, window: number }[] }[]} policySeeds
 */

/** @typedef {import('./config.js').Config} Config */

/**
 * One window of a policy: at most `limit` units per `window` seconds. `limit` 0 blocks.
 * @typedef {{ window: number, limit: number }} Limit
 */

/**
 * @typedef {object} PolicyRow
 * @property {string} name
 * @property {string} description
 * @property {string} limits        JSON {@link Limit}[] sorted by window; `[]` for bucket algorithms.
 * @property {'sliding'|'token_bucket'|'leaky_bucket'} algorithm
 * @property {number|null} capacity        Bucket size (token and leaky bucket).
 * @property {number|null} refill_per_sec  Token bucket refill rate.
 * @property {number|null} drain_per_sec   Leaky bucket drain rate.
 * @property {number} dry_run               1: count and report `wouldDeny`, never deny.
 * @property {string} created_by
 * @property {number} created_at
 * @property {number} updated_at
 */

/**
 * @typedef {object} BucketSpec
 * @property {'token'|'leaky'} kind
 * @property {number} capacity
 * @property {number} rate          Units per second (refill for token, drain for leaky).
 */

/**
 * Stored bucket state: tokens left (token) or water level (leaky) at `updatedAt`.
 * @typedef {{ level: number, updatedAt: number, idleAt?: number }} BucketState
 */

/**
 * @typedef {object} BlockRow
 * @property {string} policy
 * @property {string} subject
 * @property {string} reason
 * @property {number|null} expires_at
 * @property {string} created_by
 * @property {number} created_at
 */

/**
 * @typedef {object} OverrideRow
 * @property {string} policy
 * @property {string} subject
 * @property {string} limits        JSON {@link Limit}[] (sliding policy) or `{ capacity, rate }` (bucket policy).
 * @property {string} note
 * @property {number|null} expires_at
 * @property {string} created_by
 * @property {number} created_at
 * @property {number} updated_at
 */

/**
 * @typedef {object} CheckInput
 * @property {string} policy
 * @property {string} subject
 * @property {number} [cost]        Units to consume, default 1.
 */

/**
 * @typedef {object} ReleaseInput
 * @property {string} policy
 * @property {string} subject
 * @property {number} [cost]        Units to give back, default 1.
 * @property {string} [consumedAt]  ISO 8601 instant the units were originally consumed at; default
 *   now (matches the pre-Stage-5 behavior of always targeting the current window).
 */

/**
 * State of one window for one subject at one instant.
 * @typedef {object} LimitState
 * @property {number} window
 * @property {number} limit
 * @property {number} used          Sliding-window estimate.
 * @property {number} remaining
 * @property {boolean} allowed      Whether `cost` more units fit.
 * @property {number} resetAt       End of the current window, ms.
 * @property {number|null} retryAfter  Seconds until `cost` units fit; null when the window is blocked.
 */

/**
 * @typedef {object} Decision
 * @property {string} policy
 * @property {string} subject
 * @property {boolean} allowed
 * @property {number} cost
 * @property {'policy'|'override'} source
 * @property {'sliding'|'token_bucket'|'leaky_bucket'} algorithm
 * @property {boolean} dryRun       The policy is in dry-run: `allowed` is always true for it.
 * @property {boolean} wouldDeny    Whether enforcement would have denied this check (dry-run reports it).
 * @property {'blocked'|'limited'|null} reason  Why `allowed` is false; null when allowed.
 * @property {boolean} blocked
 * @property {number} limit         Of the most restrictive window.
 * @property {number} remaining
 * @property {number} resetAt
 * @property {number|null} retryAfter
 * @property {LimitState[]} limits
 * @property {number} consumedAt   The instant this decision was evaluated at (ms since epoch); when
 *   `allowed` and not a peek, the instant consumed. Pass back as `release()`'s `consumedAt` so the
 *   release targets the window that was actually consumed, even after it has rolled over.
 */

/** @typedef {import('fastify').FastifyBaseLogger} Logger */

export {};
