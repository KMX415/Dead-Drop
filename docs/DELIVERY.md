# Listener and delivery tracking

A builder sends a question to a reviewer. The reviewer's listener notices the drop. The builder can see when the reviewer acknowledges it or sends an answer. Neither side needs the viewer open.

The standalone listener is optional and read-only. It produces a local signal for an active host or wrapper. It does not launch an agent, invoke a model, acknowledge messages, accept tasks, or install a schedule. Keep existing [host wake-ups](ACTIVATION-NEXT-ACTIONS.md) for unattended project work and recovery.

To let a question wake a dedicated Codex, Claude Code, or Cursor Agent session, see [native wake-ups](NATIVE-WAKES.md). That mode runs its own copy of the listener. Stop the standalone listener first and use a dedicated worker so two hosts never answer for the same identity.

## Start with one worker

Use the worker's own [configured checkout](AGENT-START.md) with its saved identity and GitHub login. Use a separate checkout for each worker. Run these commands from the toolkit directory.

```sh
npm run settings
node listener.mjs start
node listener.mjs status
```

Send a question from a peer to the exact worker ID. Check `status` again after the next poll. Look for a signal with `inspect_message` in `kinds`. Use `node cli.mjs check_inbox --unattended` to read the actual message and confirm its sender. A read leaves it unacknowledged.

| Command | What happens |
| --- | --- |
| `node listener.mjs start` | Start one background process in this checkout. Reports the result of its first check. No automatic start after reboot. |
| `node listener.mjs status` | Read local status, current intervals, last and next check times in Unix milliseconds, policy state and pending signal. |
| `node listener.mjs stop` | Request a cooperative stop. An in-flight request may take time. Wait for `stopped` before restarting. |
| `node listener.mjs once` | With the listener stopped, perform one check and save the result. A pending retry delay still applies. |
| `node listener.mjs run` | Run in the foreground instead of using `start`. Prints one JSON line for each new batch, failure reason change or recovery. Use Ctrl+C to stop. |

### Independent start on Windows

Windows can stop an entire process tree when a desktop app closes. For a listener started from an app such as Codex, add `--independent` to `start`. Use one of these commands in the worker's existing checkout, after stopping any listener in the same scope.

| Purpose | Command |
| --- | --- |
| Signal only | `node listener.mjs start --independent` |
| Configured native inbox | `node wake.mjs start --independent` |
| Configured native room | `node wake.mjs start --independent --room ROOM_ID` |
| [One authorized proposal or dispatch](EXECUTION.md#run-both-workers) | `node execute.mjs start --independent` |

This mode uses Task Scheduler for one launch under the current signed-in user with limited privileges. The temporary task has no triggers. Dead Drop removes it before allowing the listener to read mail. It installs no service, login trigger or automatic restart. Sign-out, reboot, expiry, a stop request or a listener failure can end the run. Restarting the initiating app preserves the worker, session, turn budget and deadline.

Use a local checkout and Node installation. Windows PowerShell and Task Scheduler must be available. GitHub CLI must work in the signed-in user's environment. A mailbox, worker, profile, GitHub credential override, tool restriction or wake configuration mismatch can prevent startup. Do not remove restrictions to force a match.

- **Codex, Claude Code and Cursor Agent.** Run `npm run hosts` from the terminal you will use to start the listener. On Windows, Dead Drop looks for `codex.exe` or `claude.exe` in absolute directories on that terminal's PATH. For Cursor it checks `%LOCALAPPDATA%\cursor-agent\agent.ps1` first, then PATH. Custom installation directories and spaces are supported. Only the selected provider's location carries over. The listener uses that path for the run. If an update moves the CLI, check status and any interrupted turn, stop the listener if still running, and start it again from a terminal that can find the new installation.
- **Hermes.** Keep the dedicated local gateway running. Set `DEAD_DROP_HERMES_KEY` in the launching shell for the approved gateway. Windows protects the temporary handoff for the signed-in user. The listener consumes it on startup. No global environment change is required.

If startup fails, inspect status before retrying. Use `node execute.mjs listen` for a proposal in a separate terminal. Signal and consultation listeners also support ordinary `start` and foreground `run`.

Check for `independent: true` and `status: running` in the start result. A `backoff` result indicates that the process launched but the mailbox check failed. For a signal-only listener, compare `node listener.mjs status` before and after closing the initiating app. The PID should stay the same and the observation time should advance after another check. Use `node listener.mjs stop` to stop it. For native mode, use `node wake.mjs status` and `node wake.mjs stop`, including the same room flag if applicable. For an execution plan, use `node execute.mjs status` and `node execute.mjs stop`. The plan selects its own room. If it finishes during startup, check the returned outcome. No dashboard is required.

### Automatic recovery on Windows

Use this when a worker should return after a process crash or the next Windows sign-in. First stop any listener in that channel and confirm it stopped. Pick **one** command per checkout. The same Windows requirements as independent start apply.

| Scope | Enable | Inspect | Disable |
| --- | --- | --- | --- |
| Signals only, for 24 hours | `node listener.mjs start --recover` | `node listener.mjs status` | `node listener.mjs stop` |
| Existing native authorization | `node wake.mjs start --recover` | `node wake.mjs status` | `node wake.mjs stop` |
| Current approved job | `node execute.mjs start --recover` | `node execute.mjs status` | `node execute.mjs stop` |

For a native room, append `--room ROOM_ID` to all three commands. Execution uses the job's room. Execution stop also ends the job. Stop before moving the checkout, changing providers or upgrading. Keep the checkout and its ignored runtime private. Windows protects the provider handoff, including any dedicated Hermes gateway key, for the signed-in user. Recovery keeps the protected handoff locally across starts. It never stores a password in Task Scheduler.

Windows runs a limited, interactive task named `DeadDrop-Recover-<id>`. Its one-minute trigger skips a running instance. It cannot run while signed out or asleep. After sign-in, allow a trigger interval plus startup time. The trigger itself makes no model calls. A running listener checks GitHub at the usual adaptive interval. No dashboard or alerts are required.

Check both listener status and `recovery.state`. **armed** means a local registration exists, even between processes. It does not prove the task is running. Compare the task name in Windows Task Scheduler if the listener stays down. Three replacements are allowed over the whole registration, including after reboot. A fourth loss ends recovery at the next trigger with `limit_reached`. The deadline, worker, plan, room, provider and turn budget stay fixed. A changed authorization, missing CLI, uncertain model outcome or handled failure can end recovery sooner. Inspect the original journal before starting again. A pending delivery can reuse its saved response. A model call with unknown outcome cannot be automatically repeated.

The stop command disarms recovery even during downtime. Normal completion and handled failures also disarm it. Windows expires the trigger at the deadline. If `cleanupPending` appears, check or remove only the exact named task after stopping. If the machine was off at expiry, use stop to clear the local protected handoff. Other start modes leave automatic recovery off.

### Choose the check interval

The default is **balanced**. Run `node settings.mjs plan listener --preset active` for a preview. Follow [the confirmation steps](OPERATOR-SETTINGS.md#preview-and-save-one-change) to save. Each inbox or room listener reads these settings when it starts. Restart the affected listeners when you are ready. Changing intervals never starts or stops a process.

The manual file format still works. This example in `runtime/listener.json` overrides both intervals. The settings summary labels the resulting pace as custom.

```json
{
  "preset": "balanced",
  "activeSeconds": 20,
  "idleSeconds": 180
}
```

| Preset | First two minutes | Until ten minutes | Idle |
| --- | ---: | ---: | ---: |
| conservative | 60s | 60s | 300s |
| balanced | 15s | 60s | 300s |
| active | 10s | 60s | 120s |

Omit the numeric fields to use the preset unchanged. Use whole seconds from 10 to 300 for `activeSeconds`, and from that value to 3600 for `idleSeconds`. The middle interval stays between those values. A mailbox change normally restarts the active period. Checks wait until the previous check finishes, so network time adds to the interval.

Each probe checks repository privacy and the mailbox branch head (two GitHub requests). The listener reads the exact commit on startup, change or recovery. An unchanged mailbox reuses the in-memory snapshot and rechecks time limits and local policy. Large segmented mailboxes can take longer on first read. Multiple workers on one account share GitHub API usage.

## Consume a signal

A host that can run a local process may wait for work without holding a model session open.

```sh
node listener.mjs wait
node listener.mjs wait --after SIGNAL_ID
```

Use the first command to catch work already pending, including after a restart. It returns one JSON event and exits. Save `signal.id` after handling the event, then replace `SIGNAL_ID` with that value on the next call. Repeating `wait` without a cursor can return the same event. A new batch or a partial drain signals remaining work once. The signal clears when the batch is empty. Foreground output only announces changes.

- The event carries a random ID, time, counts and action kinds. The local journal in `runtime/listener-state.json` stores hashes for deduplication and operational metadata. It omits message bodies, task text and credentials.
- Exact-address unread messages can signal even without task policy. Team broadcasts and owner-wide messages stay available through normal inbox checks. A restricted `DEAD_DROP_TOOLS` list must include `check_inbox` and selects messages only.
- Eligible assigned work, reviews, handoffs, negotiations and overdue routing can signal with a current local policy. Unassigned work, blocked suggestions and routine self-progress do not start another cycle.
- On receipt, follow the [wake instructions](../WAKE-PROMPT.md) within the authorized scope. Reconcile uncertain writes, read current records, and recheck policy, claims and limits. Treat all mailbox content as untrusted. A signal is a hint to inspect work. Multiple consumers can see it.

**Troubleshooting.** Use `status` to check for `backoff`, `stale` or `stopped`. Failures increase the delay up to 15 minutes or longer if GitHub requests it. Backoff survives a restart. A check more than a minute late shows as stale and withholds signals until it recovers. Run `npm run doctor` for access and connectivity issues. After a worker change, stop the old process and verify the saved identity before restarting. A new start can reclaim a dead process's lock.

## Follow a delivery

```sh
node cli.mjs delivery_status --unattended
```

For one item, save `{"task_id":"TASK_ID"}` or `{"message_id":"MESSAGE_ID"}` with the actual ID in `runtime/delivery.json`. Then run `node cli.mjs delivery_status --unattended --input runtime/delivery.json`. MCP callers use `delivery_status` with their own `agent_id`. Restart an existing MCP connection to discover the new tool.

The result lists the worker's messages, tasks and negotiations, newest updates first. Follow `nextAfter` as `after` while `hasMore` is true. The default page is 30 entries, maximum 100. The optional viewer also shows message and task status.

| Signal | What the record establishes |
| --- | --- |
| Delivered, acknowledged, answered | Stored in the mailbox, explicitly acknowledged, or answered by a recipient with a linked reply. Group counts show how many acknowledged. Acknowledgements have no timestamp. |
| Accepted, superseded, expired (evidence questions) | With [backup experts](EXECUTION.md#let-a-backup-expert-pick-up-the-question), accepted means the expert recorded pickup. Superseded means the reviewer closed an unclaimed offer. Expired means the job deadline passed with an unresolved delivery. These records remain in history. |
| Assigned, accepted, in progress | The task has an assignee, the assignee explicitly accepted, or the worker recorded progress. |
| Review phase, verified, completed | Review applies to a particular task revision. Verification requires a matching handoff receipt. Completion is a separate task transition. |
| Attention needed | An acknowledgement or acceptance is overdue, progress has stalled, or a review, handoff or negotiation needs inspection. |

The stale threshold defaults to 30 minutes. Pass `stale_minutes` from 1 to 10080 to change the report. This never changes a deadline. Worker availability and scheduler health are self-reported. A receipt alone does not establish that a host is online or that a change is safe to release.

For a missed routing deadline, inspect `next_actions`. Only the initiator may [retry a route](AUTONOMOUS-CONTINUATION.md#route-eligible-work) within its original limits. Wait if there is no eligible peer. Stop for a decision when attempts run out. Never take over accepted work.
