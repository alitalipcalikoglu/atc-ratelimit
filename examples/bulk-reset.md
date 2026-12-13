# Bulk reset

Forget the counters of many subjects in one call: after an incident, after a misconfigured limit, or after a client bug that burned its quota.

## Named subjects (write key)

```bash
rcurl -X POST $RL/v1/policies/api/subjects/reset -d '{ "subjects": ["key_1", "key_2", "203.0.113.7"] }'
```

```json
{ "removed": 5, "subjects": 3 }
```

`removed` counts the counter rows that were deleted, both window counters and bucket rows. `subjects` is the number of distinct subjects named. A subject without counters is not an error.

## Every subject (admin key)

```bash
curl -s -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  -X POST $RL/v1/policies/api/subjects/reset -d '{ "all": true }'
```

```json
{ "removed": 1840, "subjects": null }
```

A key without the `admin` role gets `403 FORBIDDEN` for `all: true`, whatever its other roles are.

## Limits and errors

| Request | Answer |
|---|---|
| More than 500 subjects | `413 BATCH_TOO_LARGE`, checked before body validation |
| Both `subjects` and `all`, neither, `all: false`, or an empty list | `400 VALIDATION_FAILED` |
| A `read` or `check` key | `403 FORBIDDEN` |
| Unknown policy | `404 POLICY_NOT_FOUND` |

## What it touches

- The counters are removed from the active counter backend and from SQLite. With `COUNTER_BACKEND=memory`, a restart does not bring them back.
- Overrides, blocks and statistics are kept. Use `DELETE /v1/policies/:name/blocks/:subject` to lift a block.
- The reset is irreversible: the removed usage cannot be restored.

## Audit

One `atc-ratelimit.subject.reset_bulk` event per call. The target is the policy, and `meta` is `{ all, subjects, removed }`. A refused `all: true` is recorded as `denied`.
