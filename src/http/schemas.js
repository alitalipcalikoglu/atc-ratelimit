/** JSON Schemas for the HTTP surface. Limit lists are validated further in the domain layer. */
export class Schemas {
  static name = { type: 'string', pattern: '^[a-z0-9]+([.\\-_][a-z0-9]+)*$', maxLength: 80 };
  static subject = { type: 'string', minLength: 1, maxLength: 200, pattern: '^[^\\u0000-\\u001f\\u007f]+$' };
  static description = { type: 'string', maxLength: 500 };
  static limits = { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['window', 'limit'], properties: { window: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 0 } } } };
  static cost = { type: 'integer', minimum: 0 };
  static algorithm = { type: 'string', enum: ['sliding', 'token_bucket', 'leaky_bucket'] };
  static capacity = { type: 'integer', minimum: 0, maximum: 1_000_000_000 };
  static rate = { type: 'number', exclusiveMinimum: 0, maximum: 1_000_000 };
  static expiresAt = { type: ['string', 'null'], maxLength: 40 };
  static cursor = { type: 'string', minLength: 1, maxLength: 512 };
  static spec = { limits: Schemas.limits, algorithm: Schemas.algorithm, capacity: Schemas.capacity, refillPerSec: Schemas.rate, drainPerSec: Schemas.rate };
  static limit = { type: 'string', pattern: '^([1-9]|[1-9][0-9]|[1-9][0-9][0-9]|1000)$' };
  /** 1-200: the policy list and the top subjects. */
  static pageLimit = { type: 'string', pattern: '^([1-9]|[1-9][0-9]|1[0-9][0-9]|200)$' };

  /**
   * @param {string[]} required
   * @param {Record<string, object>} properties
   */
  static body(required, properties) {
    return { type: 'object', additionalProperties: false, required, properties };
  }

  static check = Schemas.body(['policy', 'subject'], { policy: Schemas.name, subject: Schemas.subject, cost: Schemas.cost, peek: { type: 'boolean' } });
  static checkBatch = Schemas.body(['checks'], { checks: { type: 'array', minItems: 1, maxItems: 100, items: Schemas.body(['policy', 'subject'], { policy: Schemas.name, subject: Schemas.subject, cost: Schemas.cost }) }, peek: { type: 'boolean' } });

  /** `checkBatch` with `maxItems` set to the configured `MAX_BATCH`, so an oversized batch fails validation rather than reaching the domain. @param {number} maxBatch */
  static checkBatchBounded(maxBatch) {
    return { ...Schemas.checkBatch, properties: { ...Schemas.checkBatch.properties, checks: { ...Schemas.checkBatch.properties.checks, maxItems: maxBatch } } };
  }
  static release = Schemas.body(['policy', 'subject'], { policy: Schemas.name, subject: Schemas.subject, cost: { type: 'integer', minimum: 1 }, consumedAt: { type: 'string', maxLength: 40 } });
  static createPolicy = Schemas.body(['name'], { name: Schemas.name, description: Schemas.description, ...Schemas.spec, dryRun: { type: 'boolean' } });
  static patchPolicy = { type: 'object', additionalProperties: false, minProperties: 1, properties: { description: Schemas.description, ...Schemas.spec, dryRun: { type: 'boolean' } } };
  static override = { type: 'object', additionalProperties: false, minProperties: 1, properties: { limits: Schemas.limits, capacity: Schemas.capacity, refillPerSec: Schemas.rate, drainPerSec: Schemas.rate, note: Schemas.description, expiresAt: Schemas.expiresAt } };
  static block = Schemas.body(['subject'], { subject: Schemas.subject, reason: Schemas.description, expiresAt: Schemas.expiresAt });
  /** `subjects` has no maxItems here: more than MAX_RESET_SUBJECTS is refused with 413 BATCH_TOO_LARGE before validation. */
  static resetSubjects = { type: 'object', additionalProperties: false, properties: { subjects: { type: 'array', minItems: 1, items: Schemas.subject }, all: { const: true } }, oneOf: [{ required: ['subjects'] }, { required: ['all'] }] };

  static nameParams = { type: 'object', properties: { name: Schemas.name }, required: ['name'] };
  static subjectParams = { type: 'object', properties: { name: Schemas.name, subject: Schemas.subject }, required: ['name', 'subject'] };
  static pageQuery = { type: 'object', additionalProperties: false, properties: { limit: Schemas.limit, cursor: Schemas.cursor } };
  static policiesQuery = { type: 'object', additionalProperties: false, properties: { limit: Schemas.pageLimit, cursor: Schemas.cursor } };
  static topQuery = { type: 'object', additionalProperties: false, properties: { window: { type: 'string', pattern: '^[1-9][0-9]{0,7}$' }, limit: Schemas.pageLimit, cursor: Schemas.cursor } };
  static statsQuery = { type: 'object', additionalProperties: false, properties: { hours: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|[1-6][0-9][0-9]|7[0-1][0-9]|720)$' } } };
}
