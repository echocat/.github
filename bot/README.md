# echocat-bot

## Dependabot reviews

The `echocat-bot` GitHub App sends signed webhooks to a [Cloudflare Worker](worker.ts).
Opening, reopening, editing, marking ready or pushing to a Dependabot PR triggers a
review. Completed checks and workflow runs, final commit statuses and PR reviews trigger another
evaluation so a PR can merge after CI without another push. No workflow or
secret is needed in the target repositories. The worker queues the delivery before
acknowledging it; one consumer processes reviews against the live PR and the event's head SHA.

Every three hours (00:00, 03:00, … UTC), a Cloudflare Cron Trigger starts a
reconciliation scan. Using the App's credentials, it lists active installations,
their accessible repositories, and open PRs. Each page is a separate queue job;
failures use the same retries and dead-letter queue as webhook jobs. Open,
non-draft Dependabot PRs from the same repo re-enter the usual review path with
their observed head SHA. Look for `scheduled.reconcile` in the Worker logs.

To start the same scan immediately, run `mise run reconcile` from the repository
root with a Wrangler login (`mise run cf:login`) or `CLOUDFLARE_API_TOKEN` with
Queues Write access. It enqueues one message; the deployed Worker's `APPLY` setting applies.

To recheck just one PR, post `@echocat-bot reconcile` as a new, standalone
comment in the PR conversation. The author needs write access to the repository.
The bot evaluates the current head using its usual rules, then reacts to the
comment with 👍, including for skips and dry runs. The reaction acknowledges the
evaluation, not approval of the PR.

Post `@echocat-bot status` as a standalone PR comment to get a new comment
explaining whether the bot would approve or merge the current PR and why.
It requires the same write access and only reports the decision, even in live mode.

- **Excluded repositories:** Dependabot PRs in `echocat/.github` are left for
  human review and merge. To exclude another repository, add its lowercase
  `owner/repo` name to `excludedRepositories` in [the review policy](review.ts).
  All other repositories follow the rules below without individual registration.

- **Approve:** A non-draft Dependabot PR qualifies only if all its commits are
  verified Dependabot commits and every dependency in their metadata is a minor
  or patch update. If signed metadata omits `update-type`, the bot compares the
  npm v3 `package-lock.json` at the merge base and PR head. It accepts only a
  single modified lockfile with stable patch/minor upgrades for the named packages
  from the npm registry; other package fields must be unchanged.
  One major or unverifiable update in a group leaves the whole PR
  for human review. The approval is tied to the inspected head commit. After
  approving, the bot stops processing that PR for this event. A subsequent
  review or CI event can trigger a merge check once the approval is visible.
- **Merge:** The repository's **Allow auto-merge** setting opts it in to a
  **direct merge** by the bot. The actual target branch must have at least one
  named status check required by branch protection or an active ruleset. The
  checked head must contain the target branch tip and GitHub must report the PR
  as mergeable and `clean`. Otherwise the bot leaves it open for the next event.
  For GitHub to enforce freshness even if the target advances during the merge
  request, enable **Require branches to be up to date before merging**.

### Enable, preview and pause

1. Install `echocat-bot` on the intended repositories (choose **All repositories**
   to include new ones). Grant **Pull requests: write**, **Contents: write**,
   **Administration: read**, **Checks: read**, **Actions: read**, and **Commit statuses: read**.
   Approve any permission changes on the installation. Do not grant a rules bypass.
2. From the repository root, run `mise install`, `mise run install` and then
   `mise run cf:login` to log in to Cloudflare. In `bot/`, use the mise-managed CLI:

   ```sh
   mise x -- wrangler queues create bot-prs
   mise x -- wrangler queues create bot-prs-failed
   mise run deploy
   mise x -- wrangler secret put WEBHOOK_SECRET --name bot
   mise x -- wrangler secret put APP_PRIVATE_KEY --name bot
   ```

   The worker takes the installation and repository from each signed GitHub delivery.
   Use a new random webhook secret and the complete multiline App private key in PKCS#8 PEM
   format (`BEGIN PRIVATE KEY`). Convert a GitHub-generated RSA PEM with
   `openssl pkcs8 -topk8 -nocrypt -in github-app.pem` in a private terminal.
   Keep both PEMs out of git. Monitor [Queues usage and Free limits](https://developers.cloudflare.com/queues/platform/pricing/).
3. In the GitHub App settings activate webhooks, set the URL to the deployed
   `https://<worker-host>/github` and enter the same webhook secret. Subscribe to
   **Issue comment**, **Pull request**, **Pull request review**, **Check run**, **Check suite**, **Workflow run**, and **Status**.
   Check **Recent deliveries** for a successful ping, then run `mise x -- wrangler tail` in `bot/` while a
   qualifying PR is updated. With `APPLY = "false"` (the default), an unapproved
   head reports `ready to approve; but skipped because APPLY = false` and stops.
   To preview a merge, use a PR whose current head already has the bot's approval.
   For a merge-ready PR using squash, the log says `ready to merge (squash); but skipped because APPLY = false`.
4. Merge the workflow change to remove the old schedule before enabling writes.
   Set `APPLY = "true"` in `wrangler.toml` and redeploy to enable writes; revert to
   `"false"` and redeploy to pause writes. The worker setting is independent of Actions.

For a backlog or missed event, **Actions → PR Review → Run workflow** on the default
branch runs a [read-only inventory](../.github/workflows/review.yml) using the Actions
secret `ECHOCAT_BOT_PRIVATE_KEY`. Redeliver missed events in the GitHub App's settings.
If processing a `bot-prs` message still fails after three retries, Cloudflare moves it
to `bot-prs-failed`. Monitor that queue and redeliver the relevant GitHub event after
fixing the cause. A failing CI check is a normal review outcome and does not go there.

### Changing the bot

Edit the TypeScript sources in this directory. From the repository root, run
`mise install`, then `mise run install`, `mise run lint` and `mise run test`.
These are the same checks as in [CI](../.github/workflows/ci.yml).
The manual review workflow runs `bot/scan.ts` directly with Bun.
Deploy worker source changes from the repository root with `mise run deploy`.

### Releasing the Worker from GitHub

In **Settings → Environments → production**, restrict deployment branches to `main`.
Set the environment secret `CLOUDFLARE_API_TOKEN` to a token scoped to the target
Cloudflare account with permission to deploy the Worker and configure its queue
consumer. Set the environment variable `CLOUDFLARE_ACCOUNT_ID` to that account's ID.

Every push to `main` triggers the [release workflow](../.github/workflows/release.yml).
It runs lint and tests before deploying the pushed commit with `mise run deploy`.
To redeploy manually, select **Actions → Release Cloudflare Worker → Run workflow → main**.
