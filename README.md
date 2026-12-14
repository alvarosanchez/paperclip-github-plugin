# paperclip-github-plugin

[![npm version](https://img.shields.io/npm/v/paperclip-github-plugin)](https://www.npmjs.com/package/paperclip-github-plugin)
[![CI](https://img.shields.io/github/actions/workflow/status/alvarosanchez/paperclip-github-plugin/ci.yml?branch=main&label=CI)](https://github.com/alvarosanchez/paperclip-github-plugin/actions/workflows/ci.yml)
[![Node >=24.11](https://img.shields.io/badge/node-%3E%3D24.11-339933?logo=node.js&logoColor=white)](https://www.npmjs.com/package/paperclip-github-plugin)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](https://github.com/alvarosanchez/paperclip-github-plugin/blob/main/LICENSE)

A Paperclip plugin that lets agents work from GitHub, with GitHub as the system of record:

- **One GitHub identity per company.** Agents act as a GitHub App's bot account (or as the owner of a personal token), and the credential never reaches the agent.
- **Webhook wakes.** The App's signed webhooks wake the agent an event route names, with a short prompt about the event. Each wake runs as a hidden Paperclip operation issue, so wakes for different pull requests run in parallel and a lost run is retried. GitHub issues and pull requests are not synced into Paperclip.
- **GitHub tools.** Agents read and write issues, pull requests, reviews, check runs, labels and review threads through 26 plugin tools.
- **Shared memory.** Short notes every agent in a company can save and recall, keyed by repository and topic.

Releases up to 0.19 also synced GitHub issues into Paperclip projects. 0.20 removed issue sync and everything built on it: repository mappings, the sync job, the pull request page, the issue detail tab, the dashboard and KPI widgets, Paperclip board access and the tools that worked on Paperclip issues (`create_pull_request`, `link_github_item`, `get_issue_interaction_summary`).

## Requirements

- Node.js 24.11+ (the `@paperclipai/plugin-sdk` 2026.831 line requires it)
- A Paperclip host with plugin installation enabled, `2026.831.1` or newer. The manifest relies on explicit capabilities instead of a strict host-version gate, because development hosts can report `0.0.0` during plugin upgrade.
- A GitHub App installed on the repositories agents work on (recommended), or a GitHub token

## Install

```bash
npx paperclipai plugin install paperclip-github-plugin
```

From a local checkout:

```bash
pnpm install
pnpm build
npx paperclipai plugin install --local "$PWD"
```

## Setup

Open the plugin's settings page inside the Paperclip company you want to configure.

### GitHub access

Choose **GitHub App**, enter the App ID and paste the App's private key (`.pem`). The settings page checks the credentials against GitHub and picks the App installation: the only one, or the one on the account you name when the App is installed on several. The key is stored as a company secret named `github_sync_app_key_<company id>` and referenced from plugin config as `githubAppPrivateKeyRefs`, next to `githubAppsByCompanyId` (App ID, installation ID, slug).

The worker signs a short-lived App JWT with that key and exchanges it for an installation access token, which it caches and renews about five minutes before its one-hour expiry. Every tool call uses that token, so comments, labels, reviews and check runs are attributed to `<slug>[bot]`. App authentication takes precedence over a saved token for that company, and saving a token again switches the company back to token authentication.

The App needs Metadata (read), Contents (read), Issues and Pull requests (read and write), and Checks (read and write) for check runs. `assign_to_current_user` is not available with an App, because GitHub does not let an App assign issues to itself.

**Personal token** is the alternative. The token is stored as a company secret named `github_sync_<company id>` and referenced from plugin config as `githubTokenRefs`. Check runs need an App, so `create_check_run` and `update_check_run` fail with a token.

### GitHub App events

In **GitHub App events**:

1. Copy the **Webhook URL** (`<paperclip origin>/api/plugins/paperclip-github-plugin/webhooks/github`) into the App's webhook settings on GitHub and turn the webhook on.
2. Click **Generate secret**. The secret is saved as a company secret straight away. Paste it into the App's webhook secret on GitHub.
3. Subscribe the App to the events your routes use: Pull request, Issues, Issue comment, Pull request review, Pull request review comment, and Check suite and Workflow run for `ci_completed` and `ci_approval_requested`.
4. Write the routes as a JSON array and click **Save event routes**.

```json
[
  {
    "id": "ai-review",
    "event": "ci_completed",
    "agentId": "<reviewer agent id>",
    "repositories": ["micronaut-projects/*"],
    "excludedLabels": ["risk-tier: t0"],
    "instructions": "Run the AI review on this pull request."
  },
  { "id": "triage", "event": "issues", "agentId": "<triage agent id>", "authorTrust": "maintainer" },
  { "id": "fix", "event": "issues", "agentId": "<engineer agent id>", "handoffLabels": ["status: validated"] },
  { "id": "fix-ci", "event": "ci_completed", "agentId": "<engineer agent id>", "ownPullRequestsOnly": true, "includeDrafts": true },
  { "id": "ask", "event": "issue_comment", "agentId": "<reviewer agent id>" }
]
```

| Field | Meaning |
| --- | --- |
| `event` | `pull_request`, `issues`, `issue_comment`, `pull_request_review`, `pull_request_review_comment`, `ci_completed`, or `ci_approval_requested` (a fork pull request's workflow runs that GitHub holds until a maintainer approves them, as for first-time contributors; one wake per head commit). |
| `actions` | GitHub actions that count. Defaults: `opened`, `reopened`, `ready_for_review`, `synchronize` for pull requests; `opened` for issues; `created` for comments; `submitted` for reviews. |
| `repositories` | `owner/repo` or `owner/*`. Empty means every repository the App can see. |
| `includeDrafts`, `includeBotAuthors` | Draft pull requests and bot-authored items are skipped unless set to `true`. Bot-authored items are skipped on every route, comment routes included, so a comment on a bot's issue or pull request wakes no agent; any account GitHub marks as a bot counts, present or future. Machine users that are ordinary accounts (such as a release bot user) still need `excludedAuthors`. |
| `draftsOnly` | `pull_request` routes: wake only for draft pull requests, for an agent that reviews drafts on every push without waiting for CI, which skips drafts. Pushes that arrive while a wake waits for its run join it. |
| `wakeGroup` | Routes of one group wake their agent at most once per pull request head commit between them. Give a `draftsOnly` route and a `ci_completed` route of the same agent one group, and a draft reviewed before it was marked ready is not reviewed again when its CI finishes. When a `draftsOnly` review route gives up, it posts the same `AI review could not finish` review as a `ci_completed` one. |
| `skipMidStack` | `pull_request` and `ci_completed` routes: skip pull requests in the middle of a GitHub stack (neither the lowest unmerged one, whose base is the stack's base, nor the top one), as the template's CI builds only those. A middle pull request wakes the route once the stack below it merges and it becomes the lowest. |
| `skipPrivateRepositories` | `true` skips items in private repositories (from the event's `repository.private`; the backlog searches with `is:public`), for agents that read repositories through anonymous public clones. Defaults to `false`. |
| `requiredLabels`, `excludedLabels`, `excludedAuthors` | Case-insensitive filters. |
| `excludedHeadPrefixes` | Pull requests whose head branch starts with one of these never wake the route, such as the files sync's `sync-files-` branches on an `ownPullRequestsOnly` route. |
| `requireMention` | Comment and review events wake only when the text mentions `@<app slug>` and its author has write access to the repository; other mentions are ignored without a reply. Defaults to `true`. |
| `authorTrust` | `maintainer` or `external` wakes only for issues and pull requests whose author is one. A maintainer is the repository owner, an organization member or a collaborator, from GitHub's `author_association`; everyone else is external. Defaults to `any`. Organization members who keep their membership private can show as external. |
| `handoffLabels` | `issues` and `pull_request` routes: wake when one of these labels is added, which makes `labeled` the default action. The App's own labels wake these routes, so one agent can hand work to the next; anyone else must have write access, and a repository workflow (`github-actions[bot]`) counts as having it. |
| `ownPullRequestsOnly` | Pull request, review, comment and CI routes: wake only for pull requests the App opened, so an agent follows up on its own work and nobody else's. Bot authors then count without `includeBotAuthors`. Not allowed on `issues` routes. |
| `pullRequestsOnly` | Comment and review events: wake only for comments on pull requests, never on plain issues, for an agent that only works on pull requests, such as a reviewer answering mentions. |
| `issuesOnly` | Comment events: wake only for comments on plain issues, never on pull requests. |
| `followUp` | Comment and review events: wake on any comment, with or without a mention, from a person with write access (never a bot, nor a login in `excludedAuthors`) on an issue or pull request the App already commented on or reviewed, so maintainers talk to the agent the way they talk to each other. A mention of the App counts on any item. It replaces `requireMention`, and the prompt tells the agent the comment comes from a maintainer. The inline comments of one review wake the agent once. Not with `ownPullRequestsOnly`, whose routes already wake on every comment. |
| `giveUpLabels` | Labels the App adds to the issue or pull request when the `wakes.reconcile` job gives up on one of this route's wakes, for example `status: awaiting validation`, so a person sees it needs them. |
| `backlogPerDay` | `issues` and `ci_completed` routes with `repositories`: each UTC day, wake for at most this many (1 to 20) open issues or pull requests that already match the route, newest first, each once, so a backlog that predates the route is worked through slowly. On a handoff route the item must carry one of the labels; on a `ci_completed` route its CI must have finished. The `wakes.backlog` job runs hourly and the prompt names the event `issues.backlog` or `ci_completed.completed`. |
| `backlogUpdatedWithinDays` | With `backlogPerDay`: only open items updated within this many days (1 to 3650) enter the backlog, so the drip works on live items rather than long-abandoned ones. |
| `addLabels` | `issues` and `pull_request` routes: labels the App adds to the item after the route woke its agent, so the wake shows on GitHub, for example `status: acknowledged` on maintainers' issues. Labels the item already has are skipped; a failure is logged and keeps the wake. Mind that a label the App adds can wake a handoff route that names it. |
| `maxWakesPerExternalAuthorPerDay` | At most this many wakes a UTC day for each external author on this route: the commenter on comment events, else the issue or pull request author. Handoff routes are not limited. |
| `instructions` | Text appended to the prompt, up to 4,000 characters. |

Each matching delivery creates a wake issue assigned to the route's agent and wakes the agent for it. The issue description is the prompt: it names the event, repository, pull request or issue, head commit, labels, the label just added, the author's and commenter's trust level and any comment text, and marks GitHub text as untrusted. The agent fetches the rest with the tools and sets the issue to done when it has finished.

Wake issues have the origin `plugin:paperclip-github-plugin:operation:wake`, which keeps them out of Paperclip's default issue lists. Each one has its own task key, so wakes for different pull requests queue and run in parallel up to the agent's `maxConcurrentRuns` instead of merging into one run. A new CI wake for a pull request cancels the route's older wakes for it that have no run yet. Any other event (a comment, a backlog pick or a requeue) whose route already has a wake for the same item still waiting for its run joins that wake instead: its prompt is added to the wake's description, so a burst of comments, such as a reply to every inline thread of a review, costs one run. A wake takes up to 20 events, and once its run has started, the next event starts a wake of its own. Every 5 minutes the `wakes.reconcile` job looks at open wake issues with no queued or running run, 10 minutes after their last wake, doubling each time. If the last run succeeded, it closes the issue, unless the agent blocked it. It also closes an issue with any successful run when a later Paperclip follow-up run or retry for it failed or blocked it. If there was no run, or the run failed or timed out, it wakes the agent again, and after 3 wakes it blocks the issue and tells people on GitHub, once: it removes the route's `addLabels` from the item, adds its `giveUpLabels`, and comments. On a pull request, a `ci_completed` route that is not `ownPullRequestsOnly` posts a comment-only review on the head that starts with `AI review could not finish`, which the review policy reads as an unavailable AI pass, so maintainers decide. Finished work is never run twice. A wake that cannot be created, or a CI delivery whose pull request cannot be looked up, fails the delivery, so it appears in the App's delivery log and can be redelivered.

`ci_completed` fires when every check run on a pull request's head commit has finished, not counting the App's own checks, so a review can wait for CI. It comes from `check_suite` and `workflow_run` deliveries, finds pull requests from forks through the commit, and reports the overall result as `success` or `failure`.

Every delivery's signature is checked against the company's webhook secret before anything in it is used, and only deliveries from the company's App installation are accepted. A delivery carries no company context, so the worker reads each company's own config to find the one that owns the installation. The App's own activity never wakes an agent. A redelivery, or several CI suites finishing on one commit, wakes each route once. A delivery with a bad signature is rejected and shows as failed in the App's delivery log.

### Issue Type and Status

`githubIssueFieldsByCompanyId` keeps GitHub's built-in issue Type and Status in step with labels, with no agent run. Labels stay the source of truth: the fields only mirror them.

```json
{
  "repositories": ["micronaut-projects/*"],
  "typeByLabel": { "type: bug": "Bug", "type: enhancement": "Feature", "type: docs": "Task" },
  "statusByLabel": [
    { "label": "status: in progress", "status": "In progress" },
    { "label": "status: acknowledged", "status": "Todo" }
  ],
  "defaultStatus": "Backlog",
  "pullRequestStatus": "In review"
}
```

- A type label added to an open issue sets its Type, and so does one it was opened with when it has no Type.
- A status label added or removed works the Status out again: the first `statusByLabel` entry the issue carries wins, else `defaultStatus`. A new issue gets a Status only when it has none.
- An open, non-draft pull request whose body closes the issue (`Fixes #12`) moves it to `pullRequestStatus`. The pull request event decides, since GitHub links closing references only for pull requests to the default branch; on later label events an issue in review stays there. When the pull request closes unmerged or turns draft, the Status follows the labels again.
- Only open statuses are set, so the sync never closes or reopens an issue, and closed issues are left to GitHub. `skipPrivateRepositories` works as on routes. A failure is logged and never fails the delivery.

The App needs *Issues* read and write and the *Issues* and *Pull requests* events.

### Review automation

`githubReviewAutomationByCompanyId` runs the review checks of the Micronaut project template from the App instead of from GitHub Actions. The template's `.github/scripts/risk-tier.py` stays the one source of the logic: the worker runs it with `python3` on webhook events and posts the review policy as the App's own `review-policy` check run. The classification (`event`) only sets labels: it posts no check, the script keeps its summary for `review-policy` to show, and each classification or review-policy run completes the App's older open or failed `risk-tier` runs on the head as neutral ("Replaced by review-policy"). When the script answers `pending` (an unmet review policy), the check is left in progress instead of completed, so it blocks the merge as a required check without showing as failed; agents' CI state ignores the App's `review-policy` check. `reviewReport` chooses how the review policy is reported: `check` (default, the `review-policy` check run), `both`, or `status`, the `required-reviews` commit status, whose one-line description says what it waits for (a pending status reads as a gate, where an in-progress check read as a running job). With `status`, the App completes its open `review-policy` runs on the head, and keeps one comment on the pull request when the script asks for one (a declared tier below the classified one, a classification that failed), editing it in place and deleting it when no longer needed. The first deferred-job run after `reviewReport` changes to `both` or `status` sweeps every open pull request it covers, 25 per run (past the search's 1000-result cap, by querying older pull requests in turn; a sweep cut at that cap by an older version catches up once), so pull requests without new events get the status before a ruleset requires it. Agents' CI state ignores the `required-reviews` status too.

```json
{
  "repositories": ["micronaut-projects/*"],
  "mode": "shadow",
  "scriptRef": "<full commit SHA of micronaut-project-template>",
  "rulesRef": "master",
  "typesafeApiKeyRef": { "type": "secret_ref", "secretId": "<uuid>" }
}
```

- The script runs at `scriptRef`, a full commit SHA, so a template merge runs no new code until the pin moves. The global rules come from `rulesRef`, and the repository's `.github/risk-tiers.toml` and CODEOWNERS from the pull request's base commit.
- `event` (the risk tier) runs on pull request events as the workflow did: not on drafts, and on label events only for `risk-tier: `, `ai-use: `, `type: breaking` and `type: merge-up`. `review` (the review policy) runs on every pull request event, `review_requested` included (where the script takes back requests made before a pull request is ready; that action never re-runs `event`), on reviews, and when checks or commit statuses of other apps finish on a head commit. `issue` runs on issues opened or edited and only logs its result. `commands` limits which run.
- `shadow` mode (the default) changes no labels, asks nobody to review, and reports a failure as a neutral check titled "Shadow, would fail: …", so it cannot hold anything up. `enforce` labels, requests reviewers and fails the check.
- Each run gets a fresh directory and only the variables the script reads: the installation token, the Jev key, and `RISK_TIER_ACTOR` set to the App's bot login. The script's state directory (`state.json`, Jev's last answer, and `labels.json`, the labels it set) is kept in company state per pull request or issue.
- After each `review` on a pull request labelled `risk-tier: T0`, the script's `automerge` runs for that pull request alone (`--repository`, `--number`) with the same state directory, and merges it when the script's rules allow (shadow mode passes `--dry-run`). Leave `automerge` out of `commands` to turn this off.
- `syncMerge` (`{ "authors": ["micronaut-build"], "headPrefix": "sync-files-" }`) merges files-sync pull requests from the App after their `review`: opened by one of `authors` from a `headPrefix` branch of the same repository, on any base branch, once the base branch's required checks passed (every check, when it requires none). A failed check of a required name from another app, such as an old workflow's, keeps it open too, because GitHub refuses that merge even when the rule pins the passing app. It merges at the head it checked and deletes the branch; a red or refused pull request is left open. Shadow mode only logs.
- `markReady` (`{ "mode": "shadow" }`) marks a draft pull request ready for review during its `review`, when the App's last approving or change-requesting review approves the current head and the base branch matches one of `baseBranches` (anchored regular expressions; `master`, `main` and `x.y.x` by default). A draft stacked on another pull request's branch matches none and stays a draft until it is retargeted, which runs `review` again. It uses the App's installation token, so the `ready_for_review` event starts the repository's workflows. It never converts a pull request to draft. Its own `mode` is independent of the automation's: `shadow` only logs `would be marked ready`, `enforce` marks it.
- A burst of events on one pull request is folded into at most two runs, two pull requests run at a time, and a failure is logged and never fails the delivery.

The worker needs `python3` 3.11 or later. The App needs *Checks* read and write, *Pull requests* and *Issues* read and write, *Contents* read and write (to merge and delete sync branches), *Commit statuses* read, and the *Pull request*, *Pull request review*, *Issues*, *Check suite*, *Check run* and *Status* events.

### Scheduled workflows

`githubScheduledWorkflowsByCompanyId` replaces a nightly cron in every repository, which takes a runner whether or not anything changed. Once a UTC day, at or after `hourUtc`, the `workflows.scheduled` job dispatches `workflow` on the default branch of each repository of the installation that matches `repositories` (not archived, and not private unless `skipPrivateRepositories` is false), unless the workflow's newest run there is for the branch's current head and succeeded or is still running. Repositories without the workflow are skipped. Shadow mode, the default, only logs. The workflow needs a `workflow_dispatch` trigger, and the App needs Actions write.

```json
{
  "<company id>": [
    { "id": "snapshots", "workflow": "publish-snapshot.yml", "repositories": ["micronaut-projects/*"], "hourUtc": 23, "mode": "enforce" }
  ]
}
```

### Comment workflows

`githubCommentWorkflowsByCompanyId` replaces an `issue_comment` trigger, which starts a workflow run for every comment on every issue and pull request only to skip it. When someone with write access posts a new pull request comment whose first word is `command` (such as `/sonar`, optionally followed by the full 40 character SHA they reviewed), the plugin dispatches `workflow` on the default branch with the inputs `pr`, `sha` (empty when none was given) and `requested_by`, and reacts with eyes. An abbreviated SHA gets a reply instead, and comments from anyone else are ignored. Shadow mode, the default, only logs. The App needs Actions write and the *Issue comment* event.

```json
{
  "<company id>": [
    { "command": "/sonar", "workflow": "sonar-pr.yml", "repositories": ["micronaut-projects/*"], "mode": "enforce" }
  ]
}
```

### Files sync

`githubFilesSyncByCompanyId` replaces a template's files-sync workflow, a nightly matrix of one Actions job per repository. What to sync stays in the template, in `manifestPath` (default `.github/files-sync.json`): the repositories, a workflows directory copied without its `exclude` list (as `rsync -F` did), single `files` (skipped where the target has `<file>.lock`), `mirror` directories copied with deletion (a target file with a `.lock` beside it is left alone), paths to `remove`, and the pull request's branch prefix, commit message, title, body and labels. Once a UTC day, at or after `hourUtc` (template changes wait for it, so a day of template merges costs each repository one CI run), the `files.sync` job compares Git blob SHAs and modes through the API, without a clone, and for each repository whose default branch differs commits the changes on `<branchPrefix><branch>` (reset onto the current head each time) and opens or updates its pull request. A sync pull request with nothing left to change is closed. Shadow mode, the default, only logs. The App needs Contents, Pull requests and Workflows write.

```json
{
  "<company id>": { "templateRepository": "micronaut-projects/micronaut-project-template", "hourUtc": 0, "mode": "enforce" }
}
```

### GitHub rate limits

Agents, webhooks and jobs share one App installation budget. Every GitHub client uses Octokit's throttling and retry plugins: a rate limit that lifts within 20 seconds is waited out, a longer one pauses the company's installation until the reset, and calls in the meantime fail at once with the reset time (agent tools return it as their error). Review automation runs stopped by a rate limit post no check; the `review.deferred` job runs them again after the reset. The files sync and scheduled workflows run again the next hour. The worker logs the remaining budget (`GitHub rate limit status.`) every 15 minutes, and every minute while it is below 10% (`GitHub rate limit is low.`).

### Granting the tools to agents

Paperclip's tool gateway is fail-closed: an agent sees no `paperclip-github-plugin:*` tools until a tool profile includes them. Plugin tools carry no connection or catalog id, so only `tool_name` and `risk_level` selectors (or `defaultAction: "allow"`) can match them. Give each agent only the tools it needs: create a profile with `defaultAction: "deny"` and one `tool_name` include entry per tool, using the namespaced name such as `paperclip-github-plugin:submit_pull_request_review`, and bind it to the agent or the company.

```bash
API="${PAPERCLIP_API_URL:-http://localhost:3100}"
COMPANY_ID="<company id>"
AGENT_ID="<agent id>"
auth=(-H "authorization: Bearer ${PAPERCLIP_BOARD_API_KEY:?set a board API key}" -H "content-type: application/json")

entries="$(jq -n '[
  "get_pull_request", "list_pull_request_review_threads", "submit_pull_request_review",
  "create_check_run", "update_check_run", "add_pull_request_labels", "remove_pull_request_labels",
  "add_issue_comment", "recall_memories", "remember_memory", "forget_memory"
] | map({ selectorType: "tool_name", toolName: ("paperclip-github-plugin:" + .), effect: "include" })')"

profile_id="$(curl -sS --fail-with-body "${auth[@]}" -X POST "$API/api/companies/$COMPANY_ID/tools/profiles" \
  -d "$(jq -n --argjson entries "$entries" '{ profileKey: "reviewer-github-tools", name: "Reviewer GitHub tools", defaultAction: "deny", status: "active", entries: $entries }')" \
  | jq -r '.id')"

curl -sS --fail-with-body "${auth[@]}" -X POST "$API/api/companies/$COMPANY_ID/tools/profiles/$profile_id/bind" \
  -d "$(jq -n --arg id "$AGENT_ID" '{ targetType: "agent", targetId: $id, priority: 100 }')"

# Check what the agent can call now.
curl -sS --fail-with-body "${auth[@]}" "$API/api/companies/$COMPANY_ID/tools/profiles/effective/agents/$AGENT_ID" \
  | jq '[.allowedToolNames[] | select(startswith("paperclip-github-plugin:"))]'
```

`GET /api/plugins/tools?pluginId=paperclip-github-plugin` lists every tool name. An agent-scoped binding overrides a company one for that agent. To revoke, `POST .../tools/profiles/{profileId}/unbind` with the same target.

## Agent tools

Every tool that targets an issue or pull request takes `repository` (`owner/repo` or `https://github.com/owner/repo`) and `issueNumber` or `pullRequestNumber`. `search_repository_items` can take `organization` instead of `repository` to search every public repository of that organization at once; each item it returns names its repository.

| Area | Tools |
| --- | --- |
| Issues | `search_repository_items`, `get_issue`, `list_issue_comments`, `update_issue`, `assign_to_current_user`, `add_issue_comment` |
| Pull requests | `push_branch_files`, `create_pull_request`, `get_pull_request`, `update_pull_request`, `list_pull_request_files`, `get_pull_request_checks`, `request_pull_request_reviewers`, `upload_pull_request_asset` |
| Reviews | `submit_pull_request_review`, `list_pull_request_review_threads`, `reply_to_review_thread`, `resolve_review_thread`, `unresolve_review_thread` |
| Checks and labels | `create_check_run`, `update_check_run`, `add_pull_request_labels`, `remove_pull_request_labels` |
| GitHub Projects | `list_organization_projects`, `add_pull_request_to_project` |
| Build sandbox | `run_in_sandbox`, `get_sandbox_run` |
| Private repositories | `sync_private_mirror` |
| Memory | `remember_memory`, `recall_memories`, `forget_memory` |

- **AI authorship.** Everything the agents write is posted as the GitHub App's bot account, which already shows it was not written by a person, so the plugin adds no AI footer. When an agent edits a body that still carries a footer from an earlier version, the footer is dropped. `llmModel` is still accepted and ignored.
- **Reviews.** `submit_pull_request_review` submits one review with up to 50 inline comments (`path`, `line`, optional `side`, and `startLine` for a range). The verdict is `COMMENT` (default), `REQUEST_CHANGES` or `APPROVE`. An approval needs `commitId`, so it applies only to the commit the agent reviewed, and GitHub refuses one on a pull request the same App opened. Branch protection and review policies decide whether the App's approval counts.
- **Check runs gate merges.** `create_check_run` attaches a named check, such as `AI review`, to the pull request head (or an explicit `headSha`). `update_check_run` moves it to `in_progress` or completes it with a conclusion and a `title`/`summary`. Branch rules can require the check. GitHub only lets Apps write check runs.
- **Labels.** `add_pull_request_labels` and `remove_pull_request_labels` change only the named labels; removing a label the pull request does not have is reported in `notPresent`. `update_pull_request` replaces the whole set.
- **Issue state.** `update_issue` accepts GitHub's `stateReason` values `completed`, `not_planned`, `duplicate` and `reopened`. Duplicate closure needs `duplicateIssueNumber`, which the worker resolves to GitHub's id. GitHub only applies a reason while changing state.
- **Own reviews.** `get_pull_request` also returns `ownReviews`: the App's reviews of the pull request, oldest first, with state, commit, time and the first 200 characters of the body, so an agent that keeps no state between runs can tell which commit it last reviewed and how often.
- **Reviewer routing.** `get_issue` returns the `author`, all `participants` (author and commenters, with their repository association) and `reviewerCandidates` (non-bot owners, members and collaborators among them).
- **Publishing changes.** Agents never get a token or a push URL. `push_branch_files` commits up to 50 files (whole UTF-8 contents, or `delete: true`, at most 1 MiB each) to one of the agents' branches through the Git data API. With a GitHub App those are under `<app slug>/` (such as `cliponaut/issue-12`); with a token, under `agent/`. It creates the branch from `baseBranch` when it is new, keeps each file's executable bit, and moves the branch without force; `expectedHeadSha` refuses the push when someone else moved the branch. `mergeBranch` makes the commit a merge of another branch, such as a conflicting pull request's base: the commit starts from that branch's tree plus the files, which must carry the merged content of every file the agent branch changes against it, or the push is refused, so no change of the branch is lost. It refuses any other branch, paths outside the repository or under `.git`, `.github/workflows/` and `.github/actions/` (CI definitions run with the repository's secrets), and paths through a symbolic link or submodule. `create_pull_request` opens a pull request only from an agent branch of the same repository, optionally as a draft and with labels. `delete_agent_branch` removes an agent branch (or a legacy `agent/` one) that is no longer needed, such as a reproduction that did not reproduce, and refuses a branch an open pull request uses, so agents leave no branches behind. The App needs Contents and Pull requests write.
- **Fork CI approval.** `approve_pull_request_workflows` approves the workflow runs GitHub holds on a fork pull request (first-time contributors). A fixed gate approves nothing when the pull request changes `.github/`, a Gradle build script, `gradle/`, `buildSrc/`, the wrapper, `gradle.properties`, a script or a binary, or more than 100 files or 2000 lines, and returns the reasons for a maintainer. It approves only runs of the pull request's head commit from its fork. The agent reads the diff on top of the gate. The App needs Actions write.
- **Requeue stalled work.** `requeue_for_agent` wakes the agent of another `issues` or `ci_completed` route on one item that stalled with it, for example a `status: validated` issue no pull request picked up, or an agent pull request whose CI stayed red. The item must still match the route now (labels, author trust, own pull requests, finished CI), the caller cannot requeue for its own routes, and each item is requeued at most once per route; after that the tool says to hand it to a person. Meant for a weekly steward agent.
- **Build sandbox.** `run_in_sandbox` runs Gradle tasks (at most 8, optionally with up to 8 `--tests` filters) for one commit of the repository on a separate build sandbox runner, and waits up to `waitSeconds` (at most 20, since Paperclip ends a tool call after 30 seconds) for the result: status, exit code, failed tests and the end of the log. A branch name is resolved to its head commit through the App first, so agents push their code to an agent branch and test what is on GitHub. Tasks and filters that start with `-` or hold anything but names are refused, so no Gradle option or script reaches the runner. `get_sandbox_run` keeps waiting on a run; agents call it until the status is no longer `queued` or `running`. When an infrastructure failure, not the issue, stops an agent (the sandbox errored or could not download, GitHub or the runner was unreachable), `retry_later` hands the issue back to the agent's `issues` backlog routes, so a later hourly backlog run wakes it again; after 3 retries per issue the tool says none are left and the agent hands the issue to a maintainer. Configure the runner per company with `sandboxRunnerUrls` (`{ "<company id>": "http://<host>:<port>" }`) and `sandboxRunnerTokenRefs` (`{ "<company id>": { "type": "secret_ref", "secretId": "<id>" } }`) in the plugin config; the runner's contract is in SPEC.md.
- **Private repositories.** Review scripts read repositories through anonymous clones, which cannot reach a private repository, and Paperclip redacts token-like values from tool results, so a token cannot be handed to an agent either. Instead `sync_private_mirror` keeps a bare mirror of the repository in the worker, at `<PAPERCLIP_HOME>/.cache/github-private-mirrors/<owner>/<repo>.git` (the worker's home directory when the worker has no `PAPERCLIP_HOME`; `/paperclip` in the Docker image), with every branch, pull request head (`refs/pull/<n>/head`) and tag. Each call fetches with a new installation token scoped to that one repository with only `contents: read`, passed to git through the environment of the worker's own process, and returns only the mirror's path and status (`ready`, `syncing` or `failed`); it waits up to `waitSeconds` (at most 20), and while the status is `syncing` the agent calls again. Mount the mirror folder read-only in the agent's sandbox and clone or use it as an alternate from there. It works only for repositories listed exactly, without wildcards, in `githubReadTokenRepositoriesByCompanyId` (`{ "<company id>": ["owner/repo"] }`) in the plugin config, and only for agents granted the tool.
- **Assets.** `upload_pull_request_asset` takes `fileName` and `contentBase64` or a `dataUrl` (up to 10 MiB), commits it to a non-merge branch `paperclip-artifacts-pr-<number>` under `assets/pr-<number>/<head-sha>/`, and returns immutable raw URLs plus Markdown for the pull request description.
- **Memory.** A note has a topic, content up to 2,000 characters, optional tags, and either a repository or company-wide scope. Saving the same repository and topic replaces the note, and `forget_memory` removes it. `recall_memories` returns the repository's notes plus the company-wide ones, ranked by how many query words appear in the topic, tags and content, then by recency, at most 25. No model call is involved. Notes are plugin entities scoped to the company, up to 1,000 per company. Don't store secrets or personal data in them.

## Security

- Credentials are company secrets, referenced from company-scoped plugin config as `{ "type": "secret_ref", "secretId": "<uuid>" }` bindings. The worker resolves them at runtime and never stores raw credentials in plugin state, returns them from a tool, or injects them into an agent. `sync_private_mirror` uses a read-only, one-repository token inside the worker's own git process and returns only a path.
- Webhook deliveries are verified with HMAC-SHA256 against the company's webhook secret, and GitHub text in wake prompts is marked as untrusted.

### Worker-local token file

If the host cannot resolve a saved token secret for the worker (an older host, or a ref that is not bound to the plugin), the settings page stores the validated token in `${PAPERCLIP_HOME:-~/.paperclip}/plugins/github-sync/config.json` as a compatibility fallback. You can also write that file yourself:

```json
{
  "githubToken": "ghp_your_token_here",
  "githubTokensByCompanyId": {
    "company-uuid": "ghp_company_specific_token_here"
  }
}
```

Only the worker reads it, and the token is never copied into plugin state or config.

## Troubleshooting

- **Webhook deliveries fail with 502.** Releases before 0.20 read instance-wide config while handling a delivery, which Paperclip 2026.1117 refuses with `company context is required`. Upgrade the plugin.
- **Upgrading to 0.21.** Webhook wakes now need the `issues.read`, `issues.create`, `issues.update`, `issues.wakeup`, `issues.orchestration.read` and `jobs.schedule` capabilities and no longer use `agents.invoke`. Approve the new capabilities when Paperclip asks during the upgrade, or wakes fail and deliveries show as failed.
- **A wake issue is blocked.** The agent was woken 3 times and no run succeeded. Read the issue's runs, fix the cause, then set the issue back to `todo` and it is woken on the next sweep.
- **About 1% of deliveries fail with 502 and the log shows `Missing or unknown invocation scope`.** Paperclip 2026.1202 and newer refuse host calls from webhook and job handlers while an agent is in the middle of a plugin tool call. Releases from 0.44 retry those calls. Upgrade, then redeliver the failed deliveries from the App's delivery log.
- **Deliveries fail with `Rate limit exceeded for secret resolution`.** Releases before 0.21.1 resolved the webhook secret on every delivery, and Paperclip allows 30 a minute per company. Upgrade, then redeliver the failed `completed` deliveries from the App's delivery log.
- **No agent wakes.** In the App's delivery log on GitHub, check the delivery got a 2xx. Then check the company has a webhook secret (the settings page shows **Secret saved**), the App is subscribed to the route's events, and the route's filters match. Comment routes need an `@<app slug>` mention from someone with write access unless `requireMention` is `false`.
- **Tools fail with `deny_default`.** No tool profile grants the tool to that agent. See [Granting the tools to agents](#granting-the-tools-to-agents).
- **`Secret is not bound to plugin` or `Invalid secret reference for plugin`.** The company's plugin config still holds a pre-2026.831 bare secret id. Open the settings page in that company so it re-saves the reference as a binding, or save the credentials again.
- **Upgrade fails with `requires host version ... but this server is running 0.0.0`.** That is an older build with a strict host-version gate. Upgrade to a current build.

## Development

```bash
pnpm typecheck
pnpm test
pnpm build
```

`pnpm dev` watches the manifest, worker and UI bundles and rebuilds them into `dist/`. `pnpm dev:ui` serves the settings page from `dist/ui` on port 4177.

## Release process

- Every push to `main` that changes the package runs `.github/workflows/release.yml`, which typechecks, tests, builds, publishes to npm, commits the version to `package.json`, tags `v<version>` and creates the GitHub release. Changes only to `docs/`, `tests/`, `.github/`, `AGENTS.md`, `SPEC.md` or Renovate settings do not release.
- The release is the next patch by default. To release a new minor or major instead, set `nextVersion` in `package.json` in the pull request (for example `"nextVersion": "0.53.0"`); after that release the workflow sets it to the following patch again.
- A manual run of the workflow (**Actions → Release → Run workflow**) releases now, optionally with a given `version`.
- Do not create GitHub releases or bump `version` by hand.
- The package is published with npm trusted publishing through GitHub Actions OIDC, so no `NPM_TOKEN` secret is needed.

## License

Apache License 2.0. See [LICENSE](LICENSE).
