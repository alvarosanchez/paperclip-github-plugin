# GitHub plugin specification

The plugin gives the agents of a Paperclip company one GitHub identity, GitHub tools, wakes from GitHub App webhooks, and a shared memory. GitHub is the system of record: the plugin MUST NOT sync GitHub issues or pull requests into Paperclip issues or projects. Its only Paperclip issues are hidden wake issues (see Webhook wakes).

## Settings

The plugin MUST provide one settings page, scoped to the company it is opened in, where an operator can:

- save GitHub App credentials (App ID, private key, and the installation account when the App is installed on more than one), or a GitHub token
- generate the company's webhook secret, which MUST be saved as a company secret as soon as it is generated
- save the company's event routes as JSON, validated with the same rules the worker applies

Saving one company's settings MUST NOT change another company's.

## Secrets and config

- Credentials MUST be stored as company secrets and referenced from company-scoped plugin config as `{ "type": "secret_ref", "secretId": "<uuid>" }` bindings: `githubAppPrivateKeyRefs`, `githubTokenRefs` and `githubWebhookSecretRefs`, next to `githubAppsByCompanyId` and `githubEventRoutesByCompanyId`.
- The worker MUST resolve secrets at runtime with the company id and config path, and MUST NOT persist raw credentials in plugin state, return them from a tool, or put them in an agent's environment.
- When the host cannot resolve a token secret for the worker, the worker MAY keep a company-scoped copy in `${PAPERCLIP_HOME:-~/.paperclip}/plugins/github-sync/config.json` with owner-only permissions.
- Plugin config rows that still hold a pre-2026.831 bare secret id MUST be reported to the settings page so it re-saves them as bindings.

## GitHub authentication

- With App credentials, the worker MUST sign an App JWT, exchange it for an installation token, cache the token and renew it before it expires. App credentials take precedence over a token for that company.
- Without App credentials, the worker uses the company's token.

## GitHub rate limits

- Every Octokit the worker creates MUST use GitHub's throttling (rate limit waits) and retry (5xx and network errors) plugins, and MUST retry a rate limit only when its wait is at most 20 seconds.
- A spent budget (a rate limit answer, or `x-ratelimit-remaining: 0`) MUST pause the company's installation until the reset: requests of any Octokit of that company in the meantime MUST fail without a call, with an error that carries the reset time.
- The worker MUST log `x-ratelimit-remaining` per company and resource every 15 minutes, and every minute while it is below a tenth of the limit.
- A review automation job that a rate limit stops (in the worker or in risk-tier.py) MUST NOT post a check. It MUST be stored in company state and queued again by the `review.deferred` job (every 5 minutes) once the reset has passed, at most 50 per run.
- The files sync and scheduled workflows MUST run again on the next hourly job when a rate limit stopped part of a run.

## Webhook wakes

- The plugin MUST declare one webhook endpoint, `github`.
- A delivery carries no company context. The worker MUST find the companies whose App installation matches by reading each company's own config, and MUST NOT read instance-wide config.
- The worker MUST verify the HMAC-SHA256 signature against each candidate company's webhook secret before using the payload, and MUST reject a delivery no company verifies. A delivery that no route can use (CI not yet completed, unhandled events) MAY be dropped unverified, since nothing in it is used.
- Resolved secrets MUST be cached in memory for at most 5 minutes and cleared on every config change, because Paperclip allows 30 secret resolutions a minute per company and a CI burst delivers more webhooks than that.
- Host calls MUST be retried with a short backoff (about 14 s in total) when the host refuses them for a missing invocation scope (JSON-RPC `-32005`). Paperclip 2026.1202 and newer refuse calls made outside a host invocation, such as webhook and job handlers, while any agent tool call is in flight, and GitHub does not redeliver a failed webhook.
- Each route that matches wakes its agent once per delivery by creating a wake issue assigned to the agent and requesting a wakeup for it. Wake issues MUST use the origin kind `plugin:paperclip-github-plugin:operation:wake`, so they stay out of default issue lists, and their title MUST contain no GitHub text. Wakes MUST NOT go through `agents.invoke`, whose wakes share one task scope and overwrite each other's prompts.
- Redeliveries and repeated CI completions for one head commit MUST NOT wake a route twice. A wake that fails MUST cancel its issue, release its dedupe key and fail the delivery.
- A new CI wake for a pull request MUST cancel that route's wake issues for the same pull request that are `todo` with no run.
- Any other wake MUST join a `todo` wake issue of the same route and item whose runs have all not started (queued or waiting to retry) by appending its prompt to that issue's description before the closing note, up to 20 events per wake. If a run of that issue has started when checked again after the write, the event MUST start its own wake.
- The `wakes.reconcile` job MUST run every 5 minutes. For an open wake issue with no queued or running run, 10 minutes after its last wake doubled per attempt, it MUST close the issue when the last run succeeded (unless the agent blocked it) or when any run of the issue succeeded and a later run failed, counting only runs since a person reopened it after the job blocked it, MUST wake the agent again when there was no run or the run failed, and MUST block the issue after 3 wakes. When it blocks one, it MUST tell people on the GitHub item once (remove the route's `addLabels`, add its `giveUpLabels`, and comment, or on a review route's pull request post a comment-only review on the head starting `AI review could not finish`), and a failure to do so MUST NOT stop the sweep. It MUST NOT wake an agent again after a successful run.
- `ci_completed` MUST fire only when every check run on the pull request head has finished, not counting the App's own checks.
- The App's own activity MUST NOT wake an agent, except an App-added label on a route that lists it in `handoffLabels`. Comment routes require an App mention unless `requireMention` is `false`.
- A handoff label added by anyone but the App MUST wake a route only when the sender has write access to the repository, or is `github-actions[bot]`; a failed permission lookup MUST count as no access.
- Trust MUST come from GitHub's `author_association` in code: `owner`, `member` and `collaborator` are maintainers, anything else or nothing is external. `authorTrust` filters on the issue or pull request author.
- A route with `ownPullRequestsOnly` MUST match only pull requests whose author is the App.
- A comment route with `pullRequestsOnly` MUST NOT match comments on plain issues, and one with `issuesOnly` MUST NOT match comments on pull requests.
- A `followUp` route MUST match a comment only when its author has write access (a failed lookup counts as no), is not a bot and is not in `excludedAuthors`, and the comment mentions the App or the App already commented on or reviewed the item; the inline comments of one review MUST wake it at most once.
- The `wakes.backlog` job MUST wake a route with `backlogPerDay` at most that many times per UTC day, each open item at most once per route, only for items that pass the route's filters, and for `ci_completed` routes only when CI has finished on the head, sharing the webhook's per-commit dedupe key.
- `requeue_for_agent` MUST refuse the caller's own routes, routes other than `issues` and `ci_completed`, closed items and items that do not match the route now, and MUST wake each route and item at most once (remembered in company state).
- `retry_later` MUST only hand an issue back to `issues` routes with `backlogPerDay` of the calling agent, at most 3 times per route and issue, after which it MUST report that no retries are left.
- `addLabels` MUST be added by the App only after the wake succeeded, on webhook and backlog wakes alike, MUST skip labels the item already has, and MUST NOT undo the wake when adding fails.
- The issue field sync (`githubIssueFieldsByCompanyId`) MUST run only on verified deliveries, MUST set only open statuses (it MUST NOT close or reopen an issue), MUST change a field only when it differs, and MUST NOT fail the delivery or its wakes when GitHub refuses a change.
- The review automation (`githubReviewAutomationByCompanyId`) MUST run only on verified deliveries, MUST run the script only at a full commit SHA (`scriptRef`), MUST give it only the variables it reads (never the worker's environment), MUST NOT change labels or request reviewers in `shadow` mode and MUST report a failure there as a neutral check, MUST keep the script's state directory per pull request or issue, MUST merge only at the head it checked (sync pull requests only from configured authors and branch prefixes of the same repository, T0 pull requests only through the script's `automerge`), MUST NOT merge in `shadow` mode, MUST NOT run on its own check runs, and MUST NOT fail the delivery or its wakes when a run fails.
- The `workflows.scheduled` job MUST run each scheduled workflow at most once per UTC day, MUST dispatch only on a repository's default branch, MUST NOT dispatch where the workflow's newest run on that branch is for its current head and succeeded or is still running, and MUST NOT dispatch in `shadow` mode.
- Comment workflows (`githubCommentWorkflowsByCompanyId`) MUST run only on verified deliveries of newly created pull request comments, MUST dispatch only for commenters with write access, only on the default branch and only with a full 40 character SHA or none, and MUST NOT dispatch in `shadow` mode.
- The `files.sync` job MUST copy only files from the template's default branch head as its manifest lists them, MUST write only the `<branchPrefix><branch>` branch of each listed repository (never a default branch), MUST leave files with a `.lock` beside them alone, MUST open at most one pull request per repository, and MUST NOT write anything in `shadow` mode.
- `maxWakesPerExternalAuthorPerDay` MUST count wakes per route and external author by UTC day in company state, and MUST NOT apply to handoff routes.
- The wake prompt MUST mark GitHub text as untrusted and MUST state the author's trust level, and the commenter's on comment events.

## Agent tools

- Every tool that targets an issue or pull request MUST require `repository` and the issue or pull request number. No tool takes a Paperclip issue id.
- Content an agent writes to GitHub MUST NOT carry an AI-authorship footer; the plugin MUST strip the footer earlier versions appended.
- `submit_pull_request_review` MUST accept `APPROVE` only with `commitId`, so an approval applies only to the commit that was reviewed.
- `get_pull_request` MUST report whether the head repository differs from the base repository (`fromFork`) and the people, never bots, whose latest approving, change-requesting or dismissed review approves (`approvedBy`).
- `create_check_run` and `update_check_run` need App authentication and MUST explain that when called with a token.
- `push_branch_files` and `create_pull_request` MUST refuse any branch outside the agent prefix (`<app slug>/` with a GitHub App, else `agent/`); `delete_agent_branch` MAY also accept legacy `agent/` branches, and `push_branch_files` MUST refuse paths outside the repository, under `.git`, `.github/workflows/` or `.github/actions/`, or through a symbolic link or submodule, and MUST never force a branch. A `mergeBranch` push MUST refuse files that leave out a file the agent branch changes against that branch.
- `run_in_sandbox` MUST send the runner only the repository, a full commit SHA, task names and `--tests` filters, each matching a plain-name pattern and none starting with `-`, and MUST authenticate with the company's runner token secret. The runner contract: `POST /runs` with `{repository, ref, tasks, tests}` returns `{runId}`; `GET /runs/<id>?wait=<seconds>` returns `{runId, status, exitCode, durationSec, failedTests, logTail}`, status being `queued`, `running`, `passed`, `failed`, `error` or `timeout`; both take `Authorization: Bearer <token>`.
- `sync_private_mirror` MUST mirror only a repository listed exactly (no wildcards) in the company's `githubReadTokenRepositoriesByCompanyId`, MUST fetch with a new token scoped to that one repository with only `contents: read` (never the worker's cached installation token), MUST pass the token to git only through the environment of the worker's own git process, and MUST return only the mirror's path and sync status: no token, header or credential may appear in a result or log. It MUST run at most one sync per repository at a time and MUST build a new mirror in a temporary directory that is moved into place only once its first fetch succeeds.
- Memory notes MUST be scoped to the company and never visible to another company.

## Packaging and release

- The plugin id stays `paperclip-github-plugin`.
- The manifest MUST declare only the capabilities the worker and UI use, and no strict host-version gate.
- Every package change merged to `main` is released automatically: the next patch, or `package.json` `nextVersion` when set. The tag, GitHub release, npm version and `package.json` version MUST match.
