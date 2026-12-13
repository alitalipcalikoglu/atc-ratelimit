# Dry-run policies

A dry-run policy evaluates and counts every check exactly as enforcement would, but never refuses one. Use it to try a new limit on live traffic before it can hurt anyone.

## Create or switch a policy to dry-run

```bash
rcurl -X POST $RL/v1/policies -d '{
  "name": "export", "limits": [ { "window": 3600, "limit": 20 } ], "dryRun": true
}'
# or, for an existing policy:
rcurl -X PATCH $RL/v1/policies/export -d '{ "dryRun": true }'
```

## What a check answers

The 21st check within the hour answers:

```json
{
  "policy": "export", "subject": "user_42", "allowed": true, "dryRun": true, "wouldDeny": true,
  "reason": null, "remaining": 0, "retryAfter": 0, "...": "..."
}
```

- `allowed` is always `true`. A caller that only reads `allowed` lets the request through.
- `wouldDeny` is what enforcement would have answered. It is reported for enforced policies too, where it equals `!allowed` for a limit.
- The counters move exactly as they would under enforcement: an allowed check consumes and a would-be-denied one does not. The would-be deny rate is therefore the real one you would get after switching.
- In a batch, a dry-run check never denies the batch. The other checks in the batch are decided on their own.

## Watch it

```
ratelimit_dry_run_denials_total{policy="export"} 37
```

The metric is process-local and resets on restart; every dry-run policy has a series, at 0 until the first would-be denial. The hourly statistics (`GET /v1/policies/export/stats`) and `ratelimit_decisions_total` record what was answered, so would-be denials appear there as `allowed`; read the dry-run metric for the would-be deny count.

## Switch to enforcement

```bash
rcurl -X PATCH $RL/v1/policies/export -d '{ "dryRun": false }'
```

The next check that does not fit answers `allowed: false, reason: "limited"`.

## Pitfalls

- A subject block still refuses in dry-run (`reason: "blocked"`). Dry-run only lifts limit decisions.
- A blocking override (`limit: 0` or `capacity: 0`) on a dry-run policy is a limit decision: it answers `allowed: true, wouldDeny: true`. Use a block to stop a subject on a dry-run policy.
