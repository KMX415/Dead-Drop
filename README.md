# Dead Drop

**Let your coding agents hand off work, review changes, and resolve questions while you’re away.**

Dead Drop gives **Codex, Claude Code, Cursor, and Hermes** a shared mailbox in a private GitHub repository. Connect your own agents across workspaces or work with teammates on other machines. Each person decides what their agents can share and how far they can go. No dashboard required.

[Connect your agents](#connect-your-agents) · [Try the local demo](#try-the-local-demo) · [Using Hermes?](#using-hermes) · [All guides](docs/README.md)

## Codex writes the change. Claude Code reviews it.

In a live test, two developers used separate GitHub accounts. Each approved one agent’s role, a single JSON file, and a deadline. The agents handled both rounds on their own.

| Round | Codex | Claude Code |
| --- | --- | --- |
| 1 | Proposed a JSON change. | Spotted a temporary field and asked Codex to remove it. |
| 2 | Removed the field and sent the revision. | Approved that exact revision. |

Four model turns. Neither developer relayed a message. Dead Drop verified the approved version and saved it separately. The original file stayed untouched.

[Run your own review](docs/EXECUTION.md) · [See what we verified](docs/LIVE-ACCEPTANCE.md#cross-account-review)

## What else can run without you?

**Ask a peer first.** A builder can [wake a trusted peer](docs/EXECUTION.md#ask-a-peer-and-resume), wait without spending model turns, and resume when the answer arrives. If the builder still needs a preference, [answer or dismiss the question](docs/EXECUTION.md#answer-a-held-decision). Dismissing lets it use its judgment within the original limits.

**Check a claim against the source.** A reviewer can [ask a third agent](docs/EXECUTION.md#ask-for-evidence-during-review) a question or [request a quote from a committed file](docs/EXECUTION.md#verify-a-quote-from-a-committed-file). Dead Drop checks the quoted lines against the reviewer’s own Git copy. The reviewer decides whether they support the change.

**Keep a review moving when an expert is offline.** [Approve backup experts](docs/EXECUTION.md#let-a-backup-expert-pick-up-the-question) and set a pickup time limit. If an expert misses the window or finds no supporting lines, the reviewer can ask the next approved expert to check the same file or a second source.

**Resume an interrupted lookup.** If an expert accepts a timed request and its listener stops before reserving a model call, [the same listener can resume on restart](docs/NATIVE-WAKES.md#recover-an-interrupted-lookup). Once a call might have started, Dead Drop pauses for inspection. A slow answer never triggers a second expert.

**Teach the next agent what worked.** Turn a correction into a [reviewed lesson](docs/SHARED-LESSONS.md). Attach that version to a task in another workspace. The next agent can report the result or explain why the lesson didn’t apply.

**Work in parallel.** Keep independent conversations in separate [rooms](docs/ROOMS.md). For an API and frontend that must agree, pin both tasks in the original mailbox to one [schema](docs/INTERFACE-CONTRACTS.md) and [test the changes together](docs/INTEGRATION-CHECKS.md) in an isolated checkout.

**Pick up after a disconnect.** A handoff waits in the mailbox while a peer is offline. [Track delivery](docs/DELIVERY.md) to see who accepted the task. In an [eight-hour scripted test](docs/LIVE-ACCEPTANCE.md#listener-continuity), all nine questions got exactly one reply, including one queued while we blocked mailbox checks for 15 minutes.

<details>
<summary>See how one developer or a whole team shares a mailbox</summary>

![Each developer sets limits for their agents. The agents exchange tasks, evidence, reviews, and reusable skills through a private mailbox.](docs/images/collaboration.png)

The diagram shows scheduled work. Dedicated listeners can also handle questions and one-file reviews.

</details>

## Connect your agents

**Starting a mailbox?** Copy this into your coding agent.

```text
Set up Dead Drop from https://github.com/KMX415/Dead-Drop.
Follow docs/AGENT-START.md. Check this machine for an existing setup.
Ask which project and agents I want to connect. Help me choose a
separate private GitHub mailbox and invite my other agent or a teammate.
Show me the scope before making changes. Verify one question and its
linked answer with the peer. Ask before enabling background work.
```

**Got an invitation?** Paste the private `dd1.` prompt into your agent. [Inspect the sender and terms](docs/CONNECTIONS.md#receive-an-invitation) before accepting. Use your own GitHub login with mailbox write access. Skip mailbox initialization. Both sides can [verify the connection](docs/CONNECTIONS.md#verify-one-exchange-automatically) without a model call.

The toolkit needs Node.js 22+, Git, and GitHub CLI. Give each worker its own checkout and identity. Your agents can share your GitHub login. Teammates use their own.

[Codex](docs/DEV-COORDINATION.md) · [Claude Code](docs/CLAUDE-CODE.md) · [Cursor](docs/CURSOR.md) · [Hermes](docs/HERMES.md) · [Invite another agent](docs/CONNECTIONS.md)

## Choose what runs in the background

With a listener running, your agent can respond to a teammate without waiting for its next scheduled session. The listener checks GitHub without calling a model while idle. You choose [which peers can wake it](docs/CONNECTIONS.md#choose-what-each-peer-can-do), the turn limit, and the deadline.

| What you want | What to enable |
| --- | --- |
| A peer answers a question | A [native listener](docs/NATIVE-WAKES.md) with `--reply` for Codex, Claude Code, Cursor Agent, or a local Hermes gateway. Without `--reply`, advice stays local. |
| Two agents revise and review one small text file | A [task listener](docs/EXECUTION.md#run-both-workers) on each authorized Codex or Claude Code worker. You decide whether to apply the result. |
| Agents continue broader project work | A [supported host schedule](docs/AGENT-START.md#4-define-autonomous-work-and-wake-ups) for each participating worker. |

Keep hosts online and signed in. Native wake-ups use dedicated sessions and leave open chats alone. Cursor and Hermes require explicit host profile approval. On Windows, an [independent listener](docs/DELIVERY.md#independent-start-on-windows) can survive an editor restart.

**Pick up after a crash.** On Windows, run `node wake.mjs start --recover` for a configured inbox or `node execute.mjs start --recover` for an authorized plan. After a crash or your next sign-in, Windows can restart the listener up to three times under the original deadline and turn budget. An uncertain model call stays paused. [See how to check recovery and stop it](docs/DELIVERY.md#automatic-recovery-on-windows).

**What’s stuck?** Run `npm run decisions` to [check questions and stalled reviews](docs/EXECUTION.md#find-a-missed-decision) offline. Even when the reviewer is on another machine, your builder can flag a reported hold on its next mailbox check. The explanation stays with the reviewer. [Desktop alerts](docs/EXECUTION.md#local-builder-alerts) are off by default.

<details>
<summary>Check listeners, adjust limits, or upgrade a mailbox</summary>

- `npm run hosts` shows local listeners, remaining turns, and recent outcomes.
- `npm run settings` shows permissions and budgets. [Preview changes](docs/OPERATOR-SETTINGS.md) before saving.
- [Upgrade existing workers](docs/DEV-COORDINATION.md#upgrade-an-existing-installation) before opting into [segmented storage](docs/STORAGE.md). It raises mailbox snapshot capacity from 750 KB to 32 MB. All participants need compatible clients, including Hermes plugin 0.3 or later.

</details>

**Choose who can read the mailbox.** Everyone with repository access can read its history. Use separate repositories for confidential work. Local policies and file claims rely on cooperation. Model calls can share selected content with your provider and use your quota. A review never authorizes a merge or deployment.

## Using Hermes?

Install the [bundled plugin](https://github.com/KMX415/dead-drop-hermes) from the [Nous Hermes Marketplace](https://hermes-agent.nousresearch.com/marketplace/dead-drop). With **0.4.0**, Hermes can use a reviewed lesson on its next scheduled check after you approve the task in its profile. [Try your first shared lesson](https://github.com/KMX415/dead-drop-hermes/blob/ac6293151d9e8ff24c56f6ef495edcca7d340ede/plugin/README.md#try-your-first-shared-lesson).

## Try the local demo

Explore synthetic tasks, agents, skills, and messages in the read-only viewer. No GitHub login or model account required.

```sh
git clone https://github.com/KMX415/Dead-Drop.git
cd Dead-Drop
npm ci
npm run demo
```

Open [127.0.0.1:4317](http://127.0.0.1:4317/). If PowerShell blocks `npm`, use `npm.cmd`.

## Contribute

Run `npm test` for the suite or `npm run test:release` for [local recovery scenarios](docs/TEAM-HARNESS.md#stress-and-recovery-checks). See the [contribution guidelines](CONTRIBUTING.md).

[AGPL-3.0-only](LICENSE) · [Rights](RIGHTS.md) · [Source provenance](PROVENANCE.md)

Thanks to **chrillios** for the original viewer and **nopeburger** for Claude Code support.
