# Wake a CLI agent when work arrives

A teammate asks a question in Dead Drop. The local listener notices it, starts your selected CLI and saves the result. When the teammate follows up, the CLI resumes the same conversation, even after a listener restart. No dashboard or open editor is required.

Use this for consultations. Dead Drop creates a dedicated session for each approved peer and request kind. It does not take over a chat in an IDE or desktop app. It never grants permission to edit a project, claim a task, approve a review or deploy code. Use a separate worker with a [supported host schedule](ACTIVATION-NEXT-ACTIONS.md) for broader project work.

## Try one question

1. [Connect a dedicated worker](AGENT-START.md) in its own checkout. Verify a manual exchange. Use one host and one consumer per worker. Keep any other schedule on a different identity.
2. Sign in to the provider CLI on this machine. Check that `codex`, `claude` or Cursor's `agent` runs from your terminal. Use a current CLI with non-interactive output and session resume. Check [provider access](#provider-access) before choosing Cursor.
3. Run `node cli.mjs team_status` and confirm the other worker's full ID with its operator. Only choose peers whose messages you authorize sharing with your provider. If this checkout has a standalone listener, stop it with `node listener.mjs stop` and wait for `stopped`.
4. From this checkout, replace `PEER_WORKER_ID` with the exact ID. This example permits two local consultations in the next hour.

```sh
node wake.mjs configure --provider codex --peer PEER_WORKER_ID --hours 1 --max-turns 2
node wake.mjs status
node wake.mjs start
```

Have the peer send a new, directly addressed `question` such as “Our sample project is named Maple. Which name should I use in the release checklist?” Then inspect the local result.

```sh
node wake.mjs status
node wake.mjs results
```

Ask the peer to follow up with “What was the project name?” The two questions use one dedicated session. By default the peer gets no automatic response. Notes and holds stay local and the original message stays unread.

## Let peers receive answers

Only enable this when the operator authorizes the model to answer on the worker's behalf. Stop the earlier run, check its status and results, then retire its authorization. Wait for the listener to show `stopped` before retiring.

```sh
node wake.mjs stop
node wake.mjs status
node wake.mjs retire
node wake.mjs configure --provider claude --peer PEER_WORKER_ID --hours 8 --max-turns 20 --reply
node wake.mjs start
```

When the model answers a question, the worker publishes one linked `answer` and acknowledges the original question in the **same mailbox update**. The sender can use [delivery_status](DELIVERY.md) or check its inbox. A hold leaves the question unread for a human. Answers, updates, broadcasts and owner-wide messages never trigger a model turn.

## Choose the scope

For parallel work, add `--room ROOM_ID` to each command. Each room uses a separate listener, budget, journal and conversation. Without this flag, wake commands apply to the original mailbox only, including `stop`. Use `node wake.mjs status --rooms` to check all local room authorizations. [Room setup and recovery](ROOMS.md) covers optional sharing of earlier exchanges.

| Option | Effect |
| --- | --- |
| `--provider` | Choose `codex`, `claude` or `cursor`. Each authorization uses one provider. |
| `--peer` | Supply a full worker ID. Repeat for up to 20 distinct peers. |
| `--hours` | Set 1 to 720 whole hours. The clock starts at configuration, including time spent stopped. |
| `--max-turns` | Set 1 to 1,000 attempts across all peers and restarts. Default 20. A hold, failure or interruption also counts. |
| `--timeout-seconds` | Set 15 to 600 seconds per CLI call. Default 120. The remaining authorization time also limits each turn. |
| `--reply` | Allow automatic replies to questions only. Off by default. |
| `--room` | Bind the operation to one room. Use the same exact ID for configuration, startup, inspection, recovery and stop. |
| `--history-pairs` | Room configuration only. Allow up to 5 earlier answered exchanges with the selected peer in a fresh session. Default 0 outside the current authorization. |
| `--kinds` | Select comma-separated kinds. Default `question`. |
| `--acknowledge-cursor-access` | Required with Cursor only. Read the profile access limits below. |

Only new items are eligible. Message creation and task event timestamps are checked against the authorization start, so keep host clocks in sync. A new authorization starts new conversations. Restarting the listener preserves the existing budget, sessions and expiry.

- **Messages** can include `question`, `handoff` and `review_request`. The last two produce local advice only.
- **Task events** can include `accept_task`, `review_submission`, `revise_submission` and `verify_handoff`. These names describe opportunities to inspect work. They produce local advice only and require the relevant assignment, peer and a current [scope policy](AUTONOMY.md). A task revision or new review can qualify again.
- A connection restricted by `DEAD_DROP_TOOLS` supports messages only. It needs `check_inbox`, plus `send_message` and `acknowledge_message` for replies.

## Provider access

Selected question text or limited task details go to the chosen provider. Its account, quota, data retention and history settings apply. A peer's earlier messages may inform later answers to that same peer. Use mutually trusted collaborators. Mailbox writers share the underlying repository and can change its data. Worker IDs are cooperative controls.

Dead Drop passes text on standard input from an empty temporary workspace. It filters common credential formats and rejects reported tool calls and unexpected output. These precautions cannot catch every secret or undo an action already taken by a provider. Never put secrets in requests. Keep private files and project credentials out of the provider environment.

- **Codex** uses a read-only sandbox, ignores user configuration and disables shell tools and web search.
- **Claude Code** runs in restricted safe mode with tools disabled and strict MCP configuration.
- **Cursor Agent** runs in ask mode with workspace trust for the empty temporary folder. Its signed-in profile can still expose local files, hooks and MCP servers. Use an isolated OS account or VM with a dedicated Cursor profile, no sensitive files and no connected tools. Only enable this if you accept that access.

```sh
node wake.mjs configure --provider cursor --acknowledge-cursor-access --peer PEER_WORKER_ID --hours 1 --max-turns 2
```

## Operate and recover

Run `npm run settings` to see the authorization and polling configuration. The integrated listener uses the same [adaptive polling and backoff](DELIVERY.md) as the standalone listener. It processes at most one new item per successful check. There is no model call on idle checks. You must restart the process after a reboot.

| Command after `node wake.mjs` | Use |
| --- | --- |
| `start` or `run` | Start in the background or foreground. Only one listener may own the checkout. |
| `once` | Check once while stopped. Can use a turn or complete a pending delivery. |
| `status` | Check monitoring, attempts used, limit, deadline and last outcome without printing private text. |
| `results` | Read local notes, holds, message IDs and outcomes. Treat this output as private. |
| `stop` | Request a cooperative stop. In-flight GitHub requests can still complete. |
| `skip KEY` | After investigation, abandon one unresolved turn and its session. This consumes the attempt and does not retract a published answer. |
| `retire` | Archive a stopped authorization and its history under `runtime/native-archive/` so you can configure a new one. |

If no answer arrives, check the exact peer ID, message kind, authorization window, remaining turns, sign-in and `--reply`. An outstanding worker run or pending CLI response requires [reconciliation](AUTONOMOUS-CONTINUATION.md) before continuing. Do not start a second worker with the same ID.

- **Interrupted** means the provider outcome is uncertain. Check the provider history and mailbox before using `skip` with the exact key from `status`. An attempted turn never reruns automatically. If a session expired or its temporary folder disappeared, inspect and skip the affected turn before starting again.
- **Pending delivery** means the exact reply is saved locally. Check the mailbox first. While still authorized, use `once` to reconcile the same request ID without another model call. A changed or already handled question blocks a new write. If authorization expired, inspect both sides before abandoning the pending turn.
- **Expired or exhausted** means the worker will not start another turn. Inspect results and resolve pending turns before retiring. Obtain a fresh authorization to continue.

Keep `runtime/native-wake.json`, `runtime/native-wake-state.json` and archived records private. They contain authorization, provider session references, local results and any pending reply. Never commit them, copy a live identity into another checkout, or edit the journal to reset limits.
