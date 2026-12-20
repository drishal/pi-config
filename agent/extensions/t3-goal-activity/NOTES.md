# T3 activity for pi-better-goal

Local, read-only adapter for `pi-better-goal`. It detects this channel's T3
`delegate_task` results, issues `task_status` requests over the existing MCP
credentials, and reports activity to the goal provider. It never starts,
steers, cancels, or reads a worker transcript.

## Activation

With `pi-better-goal` installed, discover this `index.ts` through the normal
extension reload. Start with `/goal settings auto-continue off` when older T3
work has no adapter ownership record. Once launches are captured, enable it
with `/goal settings auto-continue on`. Only the goal scheduler wakes the
agent. The status client never sends a model turn itself.

- Default interval: 30 seconds per active task. Fresh terminal reads are not polled.
- Actual transport is JSON-RPC `2025-06-18` using `T3_MCP_URL` and its bearer.
- A blank explicit `T3_GOAL_ACTIVITY_URL` is absent. Actual stored endpoint is never printed.
- Session-local metadata lives under `~/.pi/agent/t3-activity/` as private
  JSON with atomically renamed writes. Only ids, label, statuses and roots.
- Before adapter launch records exist, state is unverified and holds the goal
  rather than declaring completion. Completed known tasks release the wait.
- Native T3 completion reports still arrive normally and are integrated by
  the in-process T3 tools, independently of this provider.
- No multi-thread ownership database is invented: only new observed launches
  or explicitly restored records are accepted from this channel.

## Checks

`node --test t3-activity.test.mjs` uses recorded synthetic MCP payload wrappers.
No real T3 network or worker is involved. `tsconfig.check.json` typechecks
against the installed Pi SDK with Node types.

## Lifecycle

Before first activation, use `/goal pause` so reload does not re-enable the
prior global preference. Load the adapter and enable automatic continuation
only once a known delegate is appended. New T3 launches then produce verified
work through the first status read. No state files are shared publicly.
