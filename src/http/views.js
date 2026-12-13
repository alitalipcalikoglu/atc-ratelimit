import { Limits } from '../domain/limits.js';

/** @typedef {import('../types.js').PolicyRow} PolicyRow */
/** @typedef {import('../types.js').OverrideRow} OverrideRow */
/** @typedef {import('../types.js').Decision} Decision */
/** @typedef {import('../types.js').BlockRow} BlockRow */

/** Response shapes. */
export class Views {
  /** @param {number|null} t */
  static iso(t) {
    return t === null ? null : new Date(Number(t)).toISOString();
  }

  /**
   * @param {PolicyRow} p
   * @param {{ overrides?: number, blocks?: number, allowed?: number, denied?: number, subjects?: number }} [extra]
   */
  static policy(p, extra = {}) {
    return {
      name: p.name, description: p.description, algorithm: p.algorithm, limits: Limits.parse(p.limits),
      capacity: p.capacity === null ? null : Number(p.capacity), refillPerSec: p.refill_per_sec === null ? null : Number(p.refill_per_sec), drainPerSec: p.drain_per_sec === null ? null : Number(p.drain_per_sec),
      dryRun: Number(p.dry_run) === 1,
      overrides: extra.overrides ?? 0, blocks: extra.blocks ?? 0, activeSubjects: extra.subjects ?? 0, last24h: { allowed: extra.allowed ?? 0, denied: extra.denied ?? 0 },
      createdBy: p.created_by, createdAt: Views.iso(p.created_at), updatedAt: Views.iso(p.updated_at),
    };
  }

  /** @param {OverrideRow} o @param {number} now */
  static override(o, now) {
    const raw = JSON.parse(o.limits);
    const limits = Array.isArray(raw) ? /** @type {import('../types.js').Limit[]} */ (raw) : [];
    const bucket = Array.isArray(raw) ? null : /** @type {{ capacity: number, rate: number }} */ (raw);
    return { policy: o.policy, subject: o.subject, limits, capacity: bucket?.capacity ?? null, rate: bucket?.rate ?? null, blocked: bucket ? bucket.capacity === 0 : limits.some((l) => l.limit === 0), note: o.note, expiresAt: Views.iso(o.expires_at), expired: o.expires_at !== null && o.expires_at <= now, createdBy: o.created_by, createdAt: Views.iso(o.created_at), updatedAt: Views.iso(o.updated_at) };
  }

  /** @param {BlockRow} b @param {number} now */
  static block(b, now) {
    return { policy: b.policy, subject: b.subject, reason: b.reason, expiresAt: Views.iso(b.expires_at), expired: b.expires_at !== null && b.expires_at <= now, createdBy: b.created_by, createdAt: Views.iso(b.created_at) };
  }

  /** @param {Decision} d */
  static decision(d) {
    return { ...d, resetAt: Views.iso(d.resetAt), consumedAt: Views.iso(d.consumedAt), limits: d.limits.map((l) => ({ ...l, resetAt: Views.iso(l.resetAt) })) };
  }
}
