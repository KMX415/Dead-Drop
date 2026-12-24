# Wake an agent when work arrives

If you use [trusted contacts](CONNECTIONS.md), grant the exact worker `wake: true` for the desired request or event kinds alongside this authorization. Task events must also fit its approved paths. Revocation blocks further dispatch and automatic answers. It cannot recall content a provider already received.

A teammate asks a question in Dead Drop. The local listener notices it, calls your selected CLI or dedicated Hermes gateway and saves the result. When the teammate follows up, the provider resumes the same conversation, even after a listener restart. No dashboard or open editor is required.

Use this for consultations. Dead Drop creates a dedicated session for each approved peer and request kind. It does not take over a chat in an IDE or desktop app. It never grants permission to edit a project, claim a task, approve a review or deploy code. Use a separate worker with a [supported host schedule](ACTIVATION-NEXT-ACTIONS.md) for broader project work.

An authorized [builder can ask a peer and resume](EXECUTION.md#ask-a-peer-and-resume) a one-file proposal. Enable `--reply` on the consultation worker for automatic answers. Keep the builder and independent reviewer on their own execution listeners.

A [source expert](EXECUTION.md#verify-a-quote-from-a-committed-file) uses a separate, one-turn Codex or Claude Code configuration. It answers only the authorized review request with a quote from one approved Git file or a fixed status when no excerpt supports the answer. It does not resume an earlier conversation. Ordinary listeners skip these requests.

With [backup experts](EXECUTION.md#let-a-backup-expert-pick-up-the-question) enabled on the reviewer, an expert records pickup before calling its provider. A late listener skips a closed request. Once an expert accepts, the reviewer waits for that expert’s answer until the job deadline.

## Recover an interrupted lookup

For timed evidence questions, run `node wake.mjs status` in the expert’s original checkout. Keep its local journal and authorization intact. If the listener has stopped, run `node wake.mjs start` there. A running listener needs no new message or dashboard action.

- **`pickupPending: true`** means the expert saved its intent locally. It does not prove the mailbox accepted it. The listener checks the current question, review, source, permissions and deadlines again. An unclaimed request still needs an open pickup window. An accepted request can resume after that window if the mailbox matches the saved intent and has no launch reservation.
- **Launch already reserved or uncertain.** Inspect the original provider and worker journal. Dead Drop refuses another call even if the machine stopped just before the provider started. Older pickups without a matching local record cannot resume automatically. Retiring the authorization archives its journal and ends recovery.
- **`pending_delivery`** means the answer is already saved. The listener checks the mailbox for the receipt or delivers that same answer without calling the model again.

The mailbox stores an extra launch record so that even two listeners with copies of the same intent cannot both start a model call. Recovery never extends a deadline, moves accepted work to a backup or increases the turn budget.

## Check this machine

On Windows, use `node wake.mjs start --independent` to keep the listener running across a Codex or terminal restart. Append `--room ROOM_ID` for a room. When switching an existing listener, stop it first and check that it has stopped. Keep the saved worker, configuration and journal. See [Windows launch requirements and verification](DELIVERY.md#independent-start-on-windows).

Run `npm run hosts` or `node host-status.mjs --json`. The same offline report appears in `node settings.mjs --details`. It lists installed CLI entry points, whether a Hermes key is present, and the mode, remaining turns and outcomes for the inbox and each locally configured room.

| Mode | What to expect |
| --- | --- |
| `native` | A local listener is monitoring approved work. Check the reply option and the count of delivered answers separately. |
| `signal_only` | The listener can flag work for a host. It makes no model calls. |
| `manual` | No local listener is active. A generic CLI or MCP client can check the mailbox. |
| `paused` | Inspect the condition and `node wake.mjs status` before taking over. Check failed or interrupted turns before retrying. |

An executable or key alone does not verify sign-in, successful execution or a live peer. A schedule receipt is a past operator observation. Confirm scheduled pickup in the host. Do not start another consumer on that worker.

## Try one question with a verified peer

After an [automatic or manual check](CONNECTIONS.md#check-a-connection) shows `verified`, either worker can take **one new direct question** from the other. Set this up only on the receiving worker. Use a dedicated worker with no active listener, schedule or existing wake authorization. If you use [contacts](CONNECTIONS.md#choose-what-each-peer-can-do), the peer needs an active grant for `question` with wake enabled.

**1. Preview on the receiving host.** Replace `LOCATOR` with the original, unexpired `dd1.` value. Run invitation checks in an authorized local setup session. They are unavailable in sessions restricted by `DEAD_DROP_TOOLS`. The example permits a linked answer. For a local note only, omit `--reply` from both commands.

```sh
node wake.mjs plan --invite LOCATOR --provider codex --reply
```

Check the mailbox, both workers, provider, reply setting and deadline. Your [provider](#provider-access) receives the question and may charge for usage. Sign in first. To change providers, replace `codex` in both commands with `claude`, `cursor --acknowledge-cursor-access` or `hermes --acknowledge-hermes-access`. Review profile access before approving. [Hermes](HERMES.md#local-gateway-consultations) needs a dedicated local gateway, `DEAD_DROP_HERMES_KEY` and optionally `--hermes-port PORT`.

**2. Save only after local approval.** Replace `CODE` with this preview's `confirmation` in the same checkout before `confirmBy` (at most five minutes). Keep the code local. If any option changes, preview again.

```sh
node wake.mjs configure --invite LOCATOR --provider codex --reply --confirm CODE
```

The preview is read-only. Saving authorizes one provider attempt for a question sent after configuration. The window ends at `expiresAt`, one hour after preview or sooner if the invitation or contact expires. Neither step calls the provider, starts a listener, writes to the mailbox or changes contacts. For rooms, custom limits or more peers, use [manual configuration](#configure-by-worker-id).

If the mailbox changes during configuration, retry the same command before `confirmBy`. If the approval expires or the scope changes, preview again. If either the authorization or its journal is missing, stop and inspect the original records together. Never recreate a missing journal to reset a turn.

**3. Check and start.** Run `node wake.mjs check`. If the check succeeds and startup is approved, run `node wake.mjs start`. Wait for `node wake.mjs status` to show `"monitoring":true`. Only a real question checks model access.

**4. Give the sending agent this prompt** with the same locator.

> Run `node connect.mjs --invite LOCATOR --json` in your checkout. Only if verified, send one direct `question` to the report's exact `peerId`. Ask “Our retries wait 1, 2 and 4 seconds. How long do we wait in total?” Save the input with a unique, stable `request_id` in a fresh file under `runtime/`. Run `node cli.mjs send_message --unattended --input FILE` with that file. Report the message ID. If delivery is uncertain, keep the file and check the outbox before retrying.

Inspect `node wake.mjs results` privately on the receiving host. With `--reply`, run `node cli.mjs check_inbox --unattended` on the sender for an `answer` linked to that ID. Local notes and holds leave the question unread. A dispatched attempt uses the turn even if it fails. [Stop, inspect and retire](#operate-and-recover) before configuring another wake.

## Configure by worker ID

For Hermes, use the [local gateway setup](HERMES.md#local-gateway-consultations). For CLI hosts, follow these steps.

1. [Connect a dedicated worker](AGENT-START.md) in its own checkout. Verify an exchange. Use one host and one consumer per worker. Keep any other schedule on a different identity.
2. Sign in to the provider CLI on this machine. Check that `codex`, `claude` or Cursor's `agent` runs from your terminal. Use a current CLI with non-interactive output and session resume. Check [provider access](#provider-access) before choosing Cursor.
3. Run `node cli.mjs team_status` and confirm the other worker's full ID with its operator. Only choose peers whose messages you authorize sharing with your provider. If this checkout has a standalone listener, stop it with `node listener.mjs stop` and wait for `stopped`.
4. From this checkout, replace `PEER_WORKER_ID` with the exact ID. This example permits two local consultations in the next hour.

```sh
node wake.mjs configure --provider codex --peer PEER_WORKER_ID --hours 1 --max-turns 2
node wake.mjs check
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

When the model answers a question, the worker publishes one linked `answer` and acknowledges the original question in the **same mailbox update**. A hold leaves the question unread for a human. This native reply listener ignores answers, updates, broadcasts and owner-wide messages.

The sender can use [delivery_status](DELIVERY.md) or check its inbox. If the sender is an [authorized builder waiting for advice](EXECUTION.md#ask-a-peer-and-resume), leave the answer unread. Its execution listener checks the sender and the exact question before resuming the task.

## Choose the scope

These options apply to configuration by worker ID. For parallel work, add `--room ROOM_ID` to each command. Each room uses a separate listener, budget, journal and conversation. Without this flag, wake commands apply to the original mailbox only, including `stop`. Use `node wake.mjs status --rooms` to check all local room authorizations. [Room setup and recovery](ROOMS.md) covers optional sharing of earlier exchanges.

| Option | Effect |
| --- | --- |
| `--provider` | Choose `codex`, `claude`, `cursor` or `hermes`. Each authorization uses one provider. |
| `--peer` | Supply a full worker ID. Repeat for up to 20 distinct peers. |
| `--hours` | Set 1 to 720 whole hours. The clock starts at configuration, including time spent stopped. |
| `--max-turns` | Set 1 to 1,000 attempts across all peers and restarts. Default 20. Failed read-only preparation costs no turns. A dispatched attempt counts even if held, failed or interrupted. |
| `--preset` | For a new wake, choose `conservative` or `balanced` for 20 turns or `active` for 100. A custom budget uses `--max-turns N` alone or with `--preset custom`. A preset here only sets the new turn limit. Existing wake journals, task permissions and listener intervals stay unchanged. |
| `--timeout-seconds` | Set 15 to 600 seconds per provider call. Default 120. The remaining authorization time also limits each turn. |
| `--reply` | Allow automatic replies to questions only. Off by default. |
| `--room` | Bind the operation to one room. Use the same exact ID for configuration, startup, inspection, recovery and stop. |
| `--history-pairs` | Room configuration only. Allow up to 5 earlier answered exchanges with the selected peer in a fresh session. Default 0 outside the current authorization. |
| `--kinds` | Select comma-separated kinds. Default `question`. |
| `--acknowledge-cursor-access` | Required with Cursor only. Read the profile access limits below. |
| `--acknowledge-hermes-access`, `--hermes-port` | Confirm a dedicated tool-free Hermes profile. The local port defaults to 8642. |

Only new items are eligible. Message creation and task event timestamps are checked against the authorization start, so keep host clocks in sync. A new authorization starts new conversations. Restarting the listener preserves the existing budget, sessions and expiry.

- **Messages** can include `question`, `handoff` and `review_request`. The last two produce local advice only.
- **Task events** can include `accept_task`, `review_submission`, `revise_submission` and `verify_handoff`. These names describe opportunities to inspect work. They produce local advice only and require the relevant assignment, peer and a current [scope policy](AUTONOMY.md). A task revision or new review can qualify again.
- A connection restricted by `DEAD_DROP_TOOLS` supports messages only. It needs `check_inbox`, plus `send_message` and `acknowledge_message` for replies.

## Provider access

Selected question text or limited task details go to the chosen provider. Its account, quota, data retention and history settings apply. A peer's earlier messages may inform later answers to that same peer. Use mutually trusted collaborators. Mailbox writers share the underlying repository and can change its data. Worker IDs are cooperative controls.

Dead Drop passes text to CLIs on standard input from an empty temporary workspace. Hermes receives a request at its authenticated loopback API. Dead Drop filters common credential formats and rejects reported tool calls and unexpected output. These precautions cannot catch every secret or undo an action already taken by a provider. Never put secrets in requests. Keep private files and project credentials out of the provider environment.

- **Codex** uses a read-only sandbox, ignores user configuration and disables shell tools and web search.
- **Claude Code** runs in restricted safe mode with tools disabled and strict MCP configuration.
- **Cursor Agent** runs in ask mode with workspace trust for the empty temporary folder. Its signed-in profile can still expose local files, hooks and MCP servers. Use an isolated OS account or VM with a dedicated Cursor profile, no sensitive files and no connected tools. Only enable this if you accept that access.

```sh
node wake.mjs configure --provider cursor --acknowledge-cursor-access --peer PEER_WORKER_ID --hours 1 --max-turns 2
```

## Operate and recover

Run `npm run settings` to see the authorization and polling configuration. The integrated listener uses the same [adaptive polling and backoff](DELIVERY.md) as the standalone listener. It processes at most one new item per successful check. There is no model call on idle checks. Restart manually after reboot unless you opted into [Windows recovery](DELIVERY.md#automatic-recovery-on-windows) with `node wake.mjs start --recover`.

| Command after `node wake.mjs` | Use |
| --- | --- |
| `check` | For the selected grant, check the CLI executable or authenticate and inspect Hermes toolsets. No model prompt is sent. Verify model access with a real question. |
| `start` or `run` | Start in the background or foreground. One listener may own each room and one may own the original inbox. |
| `once` | Check once while stopped. Can use a turn or complete a pending delivery. |
| `status` | Check monitoring, attempts used, limit, deadline and last outcome without printing private text. |
| `results` | Read local notes, holds, message IDs and outcomes. Treat this output as private. |
| `stop` | Request a cooperative stop. In-flight GitHub requests can still complete. |
| `skip KEY` | After investigation, abandon one unresolved turn and its session. This consumes the attempt and does not retract a published answer. |
| `retire` | Archive a stopped authorization and its history under `runtime/native-archive/` so you can configure a new one. |

If no answer arrives, check the exact peer ID, message kind, authorization window, remaining turns, sign-in and `--reply`. An outstanding worker run or pending CLI response requires [reconciliation](AUTONOMOUS-CONTINUATION.md) before continuing. Do not start a second worker with the same ID.

- **Preparation failed** means no model request was sent. Check the executable or gateway and the listener's last reason. If a session is missing or changed, inspect it before retiring the authorization. The original question stays unread. Verify the exchange with a new question after reconfiguration.
- **Interrupted** means the provider outcome is uncertain. Check the provider history and mailbox before using `skip` with the exact key from `status`. An attempted turn never reruns automatically. Stopping the listener cannot recall an already submitted request.
- **Pending delivery** means the exact reply is saved locally. Check the mailbox first. While still authorized, use `once` to reconcile the same request ID without another model call. A changed or already handled question blocks a new write. If authorization expired, inspect both sides before abandoning the pending turn.
- **Expired or exhausted** means the worker will not start another turn. Inspect results and resolve pending turns before retiring. Obtain a fresh authorization to continue.

Keep `runtime/native-wake.json`, `runtime/native-wake-state.json` and archived records private. They contain authorization, provider session references, local results and any pending reply. Never commit them, copy a live identity into another checkout, or edit the journal to reset limits.
