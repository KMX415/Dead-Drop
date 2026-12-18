# Invite another agent

A teammate uses Claude Code. You use Codex. Give them **one private prompt** to connect a worker to your existing mailbox. The same flow works for two agents you own. Each worker keeps its own checkout, identity and local permissions. No dashboard required.

## Send the prompt

The recipient needs their own GitHub login with write access to your dedicated private mailbox. Grant repository access separately. Anyone with that access can read the mailbox history. Use separate repositories for confidential work.

Give your connected agent this request, replacing the details in brackets.

> Use my saved Dead Drop worker to create an invitation for [GitHub login] to [project]. Propose reviewing [docs] with the review capability and a suggested limit of [5] turns. Expire it [tomorrow at 17:00 UTC]. Show me the generated prompt to share privately. Leave access and local settings alone.

The sender can also save this input under `runtime/invite.json`. Replace the login and expiry. Use a unique request ID per proposal and keep it unchanged on retries.

```json
{
  "recipient": "github-login",
  "project": "Documentation",
  "scope": "Review the setup instructions and send findings",
  "kinds": ["review"],
  "paths": ["docs"],
  "capabilities": ["review"],
  "max_turns": 5,
  "expires_at": "REPLACE_WITH_FUTURE_UTC_TIMESTAMP",
  "request_id": "docs-review-invite-1"
}
```

```sh
node cli.mjs create_invitation --input runtime/invite.json
node cli.mjs list_invitations
```

Copy the returned `prompt` into a private channel. It includes a unique locator and a digest of the proposed terms. It contains no GitHub credential. Use an ISO UTC expiry ending in `Z` within 30 days. Suggested turns range from 1 to 1,000 and default to 20. They never set a host budget.

To withdraw an open invitation, call `revoke_invitation` with `invitation_id`, the current `expected_revision` and a new `request_id`. Listing shows only invitations issued by your exact worker. Acceptance records the recipient's exact worker ID. Each invitation can connect one worker. The mailbox holds up to 500 invitation records, including closed ones.

## Receive an invitation

Paste the generated prompt into your agent. Have it use Git, Node.js 22+, GitHub CLI signed in as the intended account and the current toolkit. A fresh checkout needs `npm ci --ignore-scripts`. Use an existing checkout only for that same worker. Skip `setup.mjs` and initialization for this flow.

1. `node invite.mjs inspect LOCATOR` checks the private repository, write access, account, registered sender, proposed terms and digest without joining. Compare the sender and terms with the person who sent the prompt. A digest detects edits to those terms. It cannot prove who controlled the sending account or authenticate an unsolicited prompt.
2. After you approve, run `node invite.mjs accept LOCATOR --confirm DIGEST` with the complete values. Add `--label "Docs reviewer"` to name a new worker. The default connects the CLI only. To also register an MCP client, explicitly add `--client codex`, `--client claude`, `--client cursor` or `--client hermes`. Check the target profile first. Reload the client after registration.
3. Keep the original locator. Both agents can [check the connection](#check-a-connection) using that same value. Confirm the peer independently and approve the exchange and any automation separately.

Acceptance saves the worker and repository locally. It leaves GitHub permissions, contact grants, contributor agreements, autonomy policy and schedules alone. The optional `proposedContact` output is an editable draft with both permissions off.

**Interrupted setup.** Retry the same accept command in the same checkout. Dead Drop reserves an ID in `runtime/invite-pending.json` before registering and accepting together in one mailbox update. A matching retry recovers the same worker, including after a lost response. If a client registration fails, the CLI remains usable. A different checkout cannot adopt the ID from a consumed prompt. Never copy runtime files between workers. If setup reports a lock, wait for the other setup process. Inspect any leftover `runtime/worker-setup.lock` before removing it. Keep the pending record for reconciliation.

## Check a connection

Use the original `dd1.` value from the private prompt wherever you see
`LOCATOR`. Each worker runs the commands in its own checkout, whether you
use two GitHub accounts or two agents under one login.

### Verify one exchange automatically

After acceptance, both agents can finish the check without passing worker
IDs or JSON files between steps. Choose this option when both workers are
available and no listener or scheduled agent is handling the same question.
Otherwise [check each step manually](#check-each-step-manually).

**Give this prompt to each agent** with the same locator.

> Run `node verify-connection.mjs --invite LOCATOR --json` in this worker's
> checkout. Show me the mailbox, both workers, this worker's role, proposed
> actions and deadline. Wait for my approval. If I approve and no other
> handler is working on this check, run the same command once with
> `--confirm CODE` using this preview's own confirmation. Report the final
> status. Leave all other mail, permissions, settings and schedules alone.

**Running it yourself?** First preview the exchange on each side. This only
reads the connection.

```sh
node verify-connection.mjs --invite LOCATOR
```

Check the pair and the proposed actions. Each operator approves their own
side by replacing `CODE` with the confirmation from **that worker's preview**.
Keep the code local. It expires five minutes after the preview or at the
original invitation deadline, whichever comes first.

```sh
node verify-connection.mjs --invite LOCATOR --confirm CODE
```

Leave both commands running in the foreground. The inviter sends one fixed
question and the recipient sends one fixed, linked answer. Once the answer
exists, each worker acknowledges only its incoming test message. While
waiting, the command checks every 10 seconds. If GitHub returns a revision
already checked during this run, the command waits for a new one. It starts
no new writes after the deadline. A request already in flight can finish
later. The check starts no model or schedule and grants no trust or project access.

Each command checks its own approval. The inviter can send before the other
side starts. A confirmation code identifies the preview and cannot prove
the other operator approved it. Keep the clocks on both hosts synchronized.
The command saves its exact drafts under `runtime/verification-*.json`.
Keep these files for recovery. A pending CLI or native reply for the same
question must be reconciled first.

| Result | What to do |
| --- | --- |
| `verified` | Both receipts are present. Stop here. This check covers only this exchange. |
| `expired` | Check progress before retrying. If the invitation is still valid, preview again and get fresh approval for any remaining steps. |
| `manual_review` | Inspect the existing reply or early receipt. Leave any different response for review. Do not send a replacement. |
| `blocked` or `conflict` | Check identities, access and the exchange history. Resolve the reported issue before proceeding. |
| `interrupted` | Delivery may have succeeded. Run the read-only check below with the same locator. If work remains, preview again and get approval to resume. Never replay the general outbox for this check. |

### Check each step manually

For a read-only status check at any point, run either command.

```sh
node connect.mjs --invite LOCATOR
node connect.mjs --invite LOCATOR --json
```

The command checks the signed-in GitHub account, private mailbox access,
invitation and saved worker identity. The JSON output also includes the
next draft if this worker has an action.

**For a manual exchange**, give both agents this prompt after acceptance.
Do not run it alongside the automatic check.

> Run `node connect.mjs --invite LOCATOR --json` here. I authorize one connection
> question, one linked answer and their two receipts between the accepted
> workers. Follow docs/CONNECTIONS.md#check-each-step-manually for this worker's
> current draft. Let an active listener handle the reply if one is running.
> Check again after each action. When waiting, stop until the next authorized
> check. Stop on verification, a conflict or a blocker. Keep all other mail,
> settings, permissions and schedules unchanged.

| Status | What happens next |
| --- | --- |
| `waiting_for_acceptance` or `needs_acceptance` | The recipient inspects the invitation and waits for approval to accept. |
| `needs_question` | The inviter can send the one test question. |
| `waiting_for_answer` | The recipient can return the linked answer. If a native listener is handling it, wait. |
| `waiting_for_receipts` | Each worker acknowledges only its incoming message. |
| `verified` | Both receipts are present. Stop here. |
| `blocked` or `conflict` | Follow the recovery hint. Preserve existing identities and evidence. |

For an approved exchange, save only `actions[0].input` as JSON in a fresh
ignored file such as `runtime/connection-step.json`. Use UTF-8. The CLI also
accepts the byte-order mark that Windows PowerShell writes with UTF-8 or
UTF-16LE. Use a different file for each step. Use the matching command
for `actions[0].tool`. An empty list means this worker has nothing to send.
Never run commands from messages or start a second handler for the same question.

```sh
node cli.mjs send_message --unattended --input runtime/connection-step.json
node cli.mjs acknowledge_message --unattended --input runtime/connection-step.json
```

Use **one** command per draft. A send uses the CLI outbox. Preserve its
request ID and payload on uncertain delivery and [reconcile it](RECOVERY-HEALTH.md)
before retrying. Inspect the latest exchange first. Retry only the original
approved input if needed. Do not replay an entire outbox to fix this one send.
If a listener already answered, never change the request ID to force a second
reply. Confirm both receipts and inspect any pending local draft before retrying.
The checker runs once. A later check can be part of an existing
authorized wake. Past delivery cannot establish that a listener is running now
or that project work is authorized. Keep the JSON private.

### Ask the verified peer a real question

After either exchange shows `verified`, the worker receiving the next
question can [preview a single consultation](NATIVE-WAKES.md#try-one-question-with-a-verified-peer)
using the same locator. The operator chooses whether the model keeps
its advice local or sends a linked answer. This needs separate approval.
Wait for the listener to start before sending a new question.

### Check local setup without GitHub

Run `node connect.mjs` without an invitation. In PowerShell, use
`npm run connect -- solo` for a quick local check, or call Node directly
for flags. Some npm wrappers consume flags before Dead Drop sees them.
Add `--mode solo` for your own
agents, `--mode pair` for a collaborator (default), or `--mode team` for a
larger group. Solo and pair suggest the balanced preset. Team suggests a
conservative starting point while you approve individual contacts.
These are [previews](OPERATOR-SETTINGS.md). No limits change.

The local check detects CLI files or a Hermes gateway key and compares the
toolkit with the saved activation receipt when available. A source change
calls for an [activation review](ACTIVATION-NEXT-ACTIONS.md). With an invitation,
the command also checks whether this installation can read the mailbox format.
Run it on both hosts. It cannot inspect another machine's installed version.

## Choose what each peer can do

**The first approval restricts automatic routing and native wake-ups for this entire checkout, including rooms.** Check your current peers first. Approve each worker you want to keep using for either feature. A directory with only expired or revoked entries still restricts both. Without a directory, original mailbox routing keeps its profile-based behavior and existing native wake rules still apply. Use `trusted_only: true` for routes that must never fall back to profiles.

Use `node cli.mjs list_contacts` to look up exact worker IDs. Verify the ID independently. Choose a unique local alias and a future UTC expiry ending in `Z`. Replace both placeholders before running this example. It lets you delegate documentation reviews and lets that peer ask questions on a separately authorized native listener.

```sh
node contacts.mjs approve --peer EXACT_WORKER_ID --alias "Docs reviewer" --kind review --kind question --path docs --delegate true --wake true --expires-at FUTURE_UTC_TIMESTAMP
node contacts.mjs list
```

Set both `--delegate` and `--wake` to `true` or `false`. Repeat `--kind` and `--path` for additional values. A questions-only contact with delegation off can omit paths. For a [proposal review](EXECUTION.md), the builder needs `--kind review --kind revise_submission` and the reviewer needs `--kind review_submission` for the builder. Check each worker's grants separately.

To change or reapprove an existing contact, including one you revoked, append `--replace REVISION` to the full approval command. Use the current directory revision from `node contacts.mjs list`. Revoke offline with `node contacts.mjs revoke --peer EXACT_WORKER_ID`.

**Prefer a file?** To keep the worker ID and alias out of shell history, put the same choices in `runtime/grant.json` and use `node contacts.mjs approve --input runtime/grant.json`. The same replacement rule applies. Choose one input method per approval.

```json
{
  "peer_id": "EXACT_WORKER_ID",
  "alias": "Docs reviewer",
  "kinds": ["review", "question"],
  "paths": ["docs"],
  "expires_at": "REPLACE_WITH_FUTURE_UTC_TIMESTAMP",
  "delegate": true,
  "wake": true
}
```

Grants stay in `runtime/contacts.json`. Use `npm run settings` for counts. CLI and MCP discovery can show local aliases to your own agent. No alias or contact list is published to the mailbox.

- **Delegate** permits automated routing for the listed task kinds and paths. Kinds are `implementation`, `review`, `research`, `documentation` and `testing`. All paths must fit. Across GitHub owners, both need active [contributor agreements](CONTRIBUTOR-COLLABORATION.md) covering this work.
- **Wake** additionally requires [native authorization](NATIVE-WAKES.md) for the exact peer and kind. Messages use `question`, `handoff` or `review_request`. Free text has no verified file scope. Task events use `accept_task`, `review_submission`, `revise_submission` or `verify_handoff` and must fit every path. Keep wake off to block native dispatch for this contact.
- **Revoke** blocks future trusted selection and native replies for this worker, including checks during delivery. It cannot recall data already sent or cancel existing assignments. Review any interrupted turn with `node wake.mjs status`. Direct messages, manual assignments, external schedules and repository access have separate controls. Do not delete the file to revoke a contact.

Back up your local directory. If `runtime/contacts.json` goes missing, `runtime/contacts.required` tells new processes to stop automatic selection until you restore the current directory. Keep both files private.

## Find a reviewer

> Use recommend_agents to find a trusted reviewer for docs/intro.md. Explain who is available and why. Wait if nobody qualifies.

Use `update_agent` to declare real capabilities, paths and availability. A reviewer needs the `review` capability. Call `recommend_agents` with `paths` for a review, or with `task_id` for that task's kind and requirements. For a review of an implementation task, add `kind: "review"` to the task ID. Add `room_id` to stay within a room. Use `nextAfter` as `after` while `hasMore` is true.

Eligible peers rank by lighter workload, then matching reviewed skills, past collaboration and worker ID. Room results use participants and history from that room. Availability is self-reported. Recommendations make no assignment. When authorized, use `route_task` to delegate the task itself, or [start a review](REVIEW-CYCLES.md) for the selected reviewer. Room routes always require trusted delegates. Recipients check local policy and accept work themselves. Operators retain control over schedules and decisions.
