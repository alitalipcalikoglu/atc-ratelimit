# Algorithms

Every policy picks one algorithm with `algorithm`. The default is `sliding`, and policies created before the field existed are `sliding`.

| Algorithm | Fields | Behaviour | Pick it for |
|---|---|---|---|
| `sliding` | `limits: [{ window, limit }]` | At most `limit` units per `window` seconds, every window at once | Quotas: "100 per minute and 5 000 per day" |
| `token_bucket` | `capacity`, `refillPerSec` | Starts full; a check takes `cost` tokens; tokens come back continuously up to `capacity` | APIs that tolerate a burst, then a steady rate |
| `leaky_bucket` | `capacity`, `drainPerSec` | Starts empty; a check adds `cost` while the level stays within `capacity`; the level drains continuously | Smoothing traffic towards a downstream that cannot take bursts |

## Create a token bucket

Bursts of up to 20 requests, then 5 per second:

```bash
rcurl -X POST $RL/v1/policies -d '{
  "name": "search", "algorithm": "token_bucket", "capacity": 20, "refillPerSec": 5
}'
```

```json
{
  "policy": {
    "name": "search", "description": "", "algorithm": "token_bucket", "limits": [],
    "capacity": 20, "refillPerSec": 5, "drainPerSec": null, "dryRun": false,
    "overrides": 0, "blocks": 0, "activeSubjects": 0, "last24h": { "allowed": 0, "denied": 0 },
    "createdBy": "atc-console", "createdAt": "...", "updatedAt": "..."
  }
}
```

## Check against it

```bash
rcurl -X POST $RL/v1/check -d '{ "policy": "search", "subject": "key_123" }'
```

```json
{
  "policy": "search", "subject": "key_123", "allowed": true, "cost": 1,
  "source": "policy", "algorithm": "token_bucket", "dryRun": false, "wouldDeny": false, "reason": null,
  "blocked": false, "limit": 20, "remaining": 19, "resetAt": "...", "retryAfter": 0,
  "limits": [ { "window": 0, "limit": 20, "used": 1, "remaining": 19, "allowed": true, "resetAt": "...", "retryAfter": 0 } ],
  "consumedAt": "..."
}
```

A bucket decision always has exactly one `limits` entry with `window: 0`. `used` is the bucket's fill: tokens taken for a token bucket, level for a leaky bucket. `resetAt` is when the bucket is back to its resting state, full for a token bucket and empty for a leaky bucket. `remaining` can be fractional between refills. After 21 checks in the same instant the 21st answers:

```json
{ "allowed": false, "reason": "limited", "retryAfter": 1, "remaining": 0 }
```

`retryAfter` is the exact wait for `cost` to fit, rounded up to whole seconds.

## A leaky bucket

```bash
rcurl -X POST $RL/v1/policies -d '{
  "name": "sms-out", "algorithm": "leaky_bucket", "capacity": 10, "drainPerSec": 1
}'
```

Up to 10 messages can queue. Beyond that a check is refused until one has drained, which takes one second per unit.

## Release, peek, batch, overrides, top

- `release` puts units back into the bucket now. It never overfills a token bucket and never takes a leaky bucket below empty. `consumedAt` is accepted but ignored, because a bucket has no windows.
- `peek` answers without changing the level.
- A batch stays all-or-nothing when it mixes sliding and bucket policies.
- An override on a bucket policy sets `capacity`, and optionally the policy's own rate field (`refillPerSec` or `drainPerSec`), for one subject. `capacity: 0` blocks the subject. Sending `limits` for a bucket policy, or `capacity` for a sliding one, answers `400 INVALID_LIMITS`.
- `GET /v1/policies/search/top` lists subjects by bucket fill. Leave `window` out, because a bucket has no window; any `window` value answers `400 UNKNOWN_WINDOW`.

## Change the algorithm

Fields of the current algorithm merge with the stored ones:

```bash
rcurl -X PATCH $RL/v1/policies/search -d '{ "capacity": 40 }'
```

Switching to another algorithm needs the complete new definition. It forgets every counter and override of the policy, because they mean something different under the other algorithm:

```bash
rcurl -X PATCH $RL/v1/policies/search -d '{ "algorithm": "sliding", "limits": [ { "window": 60, "limit": 300 } ] }'
```

## Pitfalls

- Mixing fields is refused. For example, `token_bucket` with `drainPerSec` answers `400 INVALID_LIMITS`, and so does `sliding` with `capacity`.
- `capacity` is bounded by `MAX_COST` only for each check's `cost`. A `cost` above `capacity` can never fit and answers `400 COST_TOO_HIGH`.
- Bucket state is persisted in the `buckets` table, or flushed there by the memory backend. It survives a restart like window counters do.
