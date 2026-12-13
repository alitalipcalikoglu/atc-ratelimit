/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('../types.js').BlockRow} BlockRow */

/** Persistence for subject blocks. Expired rows stay until the cleanup worker removes them. */
export class BlockStore {
  static COLUMNS = 'policy, subject, reason, expires_at, created_by, created_at';

  /** @param {Database} db */
  constructor(db) {
    const C = BlockStore.COLUMNS;
    this.stmt = {
      upsert: db.prepare(`INSERT INTO blocks (${C}) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (policy, subject) DO UPDATE SET reason = excluded.reason, expires_at = excluded.expires_at, created_by = excluded.created_by, created_at = excluded.created_at`),
      get: db.prepare(`SELECT ${C} FROM blocks WHERE policy = ? AND subject = ?`),
      list: db.prepare(`SELECT ${C} FROM blocks WHERE policy = ? AND subject > ? ORDER BY subject LIMIT ?`),
      count: db.prepare(`SELECT COUNT(*) AS n FROM blocks WHERE policy = ? AND (expires_at IS NULL OR expires_at > ?)`),
      counts: db.prepare(`SELECT policy, COUNT(*) AS n FROM blocks WHERE expires_at IS NULL OR expires_at > ? GROUP BY policy`),
      delete: db.prepare(`DELETE FROM blocks WHERE policy = ? AND subject = ?`),
      deleteExpired: db.prepare(`DELETE FROM blocks WHERE expires_at IS NOT NULL AND expires_at <= ?`),
    };
  }

  /** @param {BlockRow} r */
  upsert(r) {
    this.stmt.upsert.run(r.policy, r.subject, r.reason, r.expires_at, r.created_by, r.created_at);
    return /** @type {BlockRow} */ (this.get(r.policy, r.subject));
  }

  /** @param {string} policy @param {string} subject */
  get(policy, subject) {
    return /** @type {BlockRow|undefined} */ (this.stmt.get.get(policy, subject));
  }

  /** Block in force at `now`, if any. @param {string} policy @param {string} subject @param {number} now */
  active(policy, subject, now) {
    const row = this.get(policy, subject);
    return row && (row.expires_at === null || row.expires_at > now) ? row : undefined;
  }

  /** Subject order; the caller pages with the last subject. @param {string} policy @param {number} limit @param {string} [after] */
  list(policy, limit, after = '') {
    return /** @type {BlockRow[]} */ (this.stmt.list.all(policy, after, limit));
  }

  /** Blocks in force. @param {string} policy @param {number} now */
  count(policy, now) {
    return Number(/** @type {{ n: number }} */ (this.stmt.count.get(policy, now)).n);
  }

  /** Blocks in force per policy. @param {number} now */
  counts(now) {
    return new Map(/** @type {{ policy: string, n: number }[]} */ (this.stmt.counts.all(now)).map((r) => [r.policy, Number(r.n)]));
  }

  /** @param {string} policy @param {string} subject */
  delete(policy, subject) {
    return Number(this.stmt.delete.run(policy, subject).changes) > 0;
  }

  /** @param {number} now */
  deleteExpired(now) {
    return Number(this.stmt.deleteExpired.run(now).changes);
  }
}
