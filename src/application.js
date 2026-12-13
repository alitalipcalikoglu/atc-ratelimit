import { Config } from './config.js';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { Lifecycle } from '@atc-web/atc-service-core/lifecycle';
import { Database } from './db.js';
import { RateLimitService } from './domain/rate-limit-service.js';
import { RateLimitApi } from './http/rate-limit-api.js';
import { CounterStore } from './store/counter-store.js';
import { OverrideStore } from './store/override-store.js';
import { BlockStore } from './store/block-store.js';
import { PolicyStore } from './store/policy-store.js';
import { MemoryCounterBackend } from './store/memory-counter-backend.js';
import { SqliteCounterBackend } from './store/sqlite-counter-backend.js';
import { CleanupWorker } from './worker.js';

/** Composition root: wires configuration, storage, domain, HTTP and the cleanup worker; owns the process lifecycle. */
export class Application {
  /** @param {Config} config */
  constructor(config) {
    this.config = config;
    this.version = readServiceVersion(import.meta.url);
    this.audit = new AuditClient({ target: config.audit });
    this.db = new Database(config.dbPath, { backupDir: config.dbBackupDir });
    this.policies = new PolicyStore(this.db);
    this.overrides = new OverrideStore(this.db);
    this.blocks = new BlockStore(this.db);
    const counters = new CounterStore(this.db);
    this.backend = config.counterBackend === 'memory'
      ? new MemoryCounterBackend(counters, { flushMs: config.counterFlushMs })
      : new SqliteCounterBackend(this.db, counters);
    this.service = new RateLimitService({ backend: this.backend, policies: this.policies, overrides: this.overrides, blocks: this.blocks, options: config });
    /** @type {import('fastify').FastifyInstance|null} */
    this.app = null;
    /** @type {CleanupWorker|null} */
    this.worker = null;
    /** @type {(reason: string) => Promise<void>} */
    this.shutdown = async () => {};
  }

  /** Build from `process.env`; exits with a readable message on bad configuration. */
  static fromEnv() {
    try {
      return new Application(Config.fromEnv());
    } catch (err) {
      if (err instanceof Error && err.name === 'ConfigError') {
        console.error(`configuration error: ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
  }

  async start() {
    const { config } = this;
    const seeded = this.service.seedPolicies(config.policySeeds);
    const api = new RateLimitApi({ config, audit: this.audit, service: this.service, policies: this.policies, overrides: this.overrides, blocks: this.blocks, db: this.db, version: this.version });
    const app = await api.build();
    this.app = app;
    if (seeded.length) app.log.info({ policies: seeded }, 'policies created from POLICY_SEEDS');
    const { shutdown } = Lifecycle.install({
      // Order and budget: core README "Shutdown order"; forceExitMs is derived in Config, kill_timeout in ecosystem.config.cjs exceeds it.
      forceExitMs: config.forceExitMs,
      log: app.log,
      steps: [
        () => this.worker?.stop(),
        () => this.app?.close(),
        () => { if (this.backend instanceof MemoryCounterBackend) this.backend.stop(); },
        async () => { const left = await this.audit.drain({ timeoutMs: config.auditDrainMs }); if (left.pending) app.log.warn(left, 'audit backlog not delivered within AUDIT_DRAIN_MS; the remaining events are lost'); },
        () => this.audit.close(),
        () => this.db.close(),
      ],
    });
    this.shutdown = shutdown;
    this.audit.logger = app.log;
    this.audit.start();
    if (this.backend instanceof MemoryCounterBackend) {
      const log = app.log.child({ component: 'counters' });
      this.backend.onError = (err) => log.error({ err }, 'counter flush failed; kept in memory for the next try');
      this.backend.start();
    }
    await app.listen({ port: config.port, host: config.host });
    this.worker = new CleanupWorker({ service: this.service, intervalMs: config.cleanupIntervalSec * 1000, logger: app.log });
    this.worker.runOnce();
    this.worker.start();
    app.log.info({ tls: config.tls !== null, counterBackend: config.counterBackend, policies: this.policies.all().length }, config.tls ? 'serving HTTPS' : 'serving plain HTTP, terminate TLS at a reverse proxy');
    if (process.send) process.send('ready'); // PM2 wait_ready
  }
}
