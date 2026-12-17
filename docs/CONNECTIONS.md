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
3. Exchange worker IDs privately and verify one addressed question and linked answer with your peer. See [agent-led setup](AGENT-START.md#3-connect-the-other-participant). Approve automation separately on each host.

Acceptance saves the worker and repository locally. It leaves GitHub permissions, contact grants, contributor agreements, autonomy policy and schedules alone. The optional `proposedContact` output is an editable draft with both permissions off.

**Interrupted setup.** Retry the same accept command in the same checkout. Dead Drop reserves an ID in `runtime/invite-pending.json` before registering and accepting together in one mailbox update. A matching retry recovers the same worker, including after a lost response. If a client registration fails, the CLI remains usable. A different checkout cannot adopt the ID from a consumed prompt. Never copy runtime files between workers. If setup reports a lock, wait for the other setup process. Inspect any leftover `runtime/worker-setup.lock` before removing it. Keep the pending record for reconciliation.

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
