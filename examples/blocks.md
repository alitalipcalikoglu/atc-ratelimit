# Subject blocks

A block stops one subject on one policy outright, with a reason and an optional expiry. It is separate from overrides: the subject's override and counters stay as they are and apply again once the block is lifted.

## Block a subject

```bash
rcurl -X POST $RL/v1/policies/api/blocks -d '{
  "subject": "203.0.113.7", "reason": "Credential stuffing 2026-09-17", "expiresAt": "2026-09-18T10:00:00Z"
}'
```

`201` with a `Location` header for a new block:

```json
{
  "block": {
    "policy": "api", "subject": "203.0.113.7", "reason": "Credential stuffing 2026-09-17",
    "expiresAt": "2026-09-18T10:00:00.000Z", "expired": false,
    "createdBy": "atc-console", "createdAt": "..."
  }
}
```

Posting the same subject again replaces the reason and the expiry and answers `200`. Omit `expiresAt`, or send `null`, to block until the block is lifted. An `expiresAt` that is not a future ISO 8601 instant answers `400 INVALID_BLOCK`.

## What checks answer

```json
{ "allowed": false, "reason": "blocked", "blocked": true, "retryAfter": 82800, "...": "..." }
```

- Nothing is counted, and the hourly statistics record a denial.
- `retryAfter` is the number of seconds until the block expires, or `null` without an expiry. A middleware should then answer 403 or 429 without a `Retry-After` header.
- A batch that contains a blocked check is denied as a whole, and nothing in it is consumed.
- A block refuses in dry-run too.

## List and look up

```bash
rcurl "$RL/v1/policies/api/blocks?limit=50"
rcurl "$RL/v1/policies/api/blocks?limit=50&cursor=<nextCursor>"
rcurl "$RL/v1/policies/api/subjects/203.0.113.7"        # { usage, override, block }
```

```json
{ "items": [ { "subject": "203.0.113.7", "...": "..." } ], "total": 1, "nextCursor": null }
```

The list is ordered by subject. `cursor` is opaque; anything that is not a `nextCursor` from this endpoint answers `400 INVALID_CURSOR`. Expired blocks stay listed with `expired: true` until the cleanup worker removes them every `CLEANUP_INTERVAL_SEC`.

## Lift a block

```bash
rcurl -X DELETE $RL/v1/policies/api/blocks/203.0.113.7     # 204
```

A subject without a block answers `404 BLOCK_NOT_FOUND`.

## Audit and metrics

`atc-ratelimit.block.create` and `atc-ratelimit.block.delete` are forwarded to the audit service. The target is the subject, and `meta` carries the policy, the reason and the expiry. `ratelimit_blocks{policy}` is the number of blocks in force. `ratelimit_blocked_checks_total{policy}` counts refused checks since process start.

## Pitfalls

- Blocks are per policy. To stop a subject everywhere, block it on every policy the gateway checks for its routes.
- Subjects are stored as given. A block on `203.0.113.7` does not match `ip:203.0.113.7`.
