# echocat

This repository hosts the [echocat organization profile](profile/README.md) and
the workflows shared across the organization.

## Dependabot reviews

Every 15 minutes the [review workflow](.github/workflows/dependabot-review.yml)
scans open PRs in the repositories accessible to `echocat-bot`. No workflow or
secret is needed in the target repositories.

- **Excluded repositories:** Dependabot PRs in `echocat/.github` are left for
  human review and merge. To exclude another repository, add its lowercase
  `owner/repo` name to `excludedRepositories` in [the review policy](automation/dependabot/review.ts).
  All other repositories follow the rules below without individual registration.

- **Approve:** A non-draft Dependabot PR qualifies only if all its commits are
  verified Dependabot commits and every dependency in their metadata is a minor
  or patch update. One major or unknown update in a group leaves the whole PR
  for human review. The approval is tied to the inspected head commit.
- **Merge:** The repository's **Allow auto-merge** setting opts it in to a
  **direct merge** by the bot. The actual target branch must have at least one
  named status check required by branch protection or an active ruleset. The
  checked head must contain the target branch tip and GitHub must report the PR
  as mergeable and `clean`. Otherwise the bot leaves it open for the next scan.
  For GitHub to enforce freshness even if the target advances during the merge
  request, enable **Require branches to be up to date before merging**.

### Enable, preview and pause

1. Install `echocat-bot` on **All repositories** of `echocat`. Grant repository
   permissions **Pull requests: write**, **Contents: write**, and
   **Administration: read**. The scanner respects the target branch rules.
2. In this repository's **Settings → Secrets and variables → Actions**, create
   the secret `ECHOCAT_BOT_PRIVATE_KEY` with the complete multiline PEM key.
3. On the default branch, select **Actions → Dependabot review → Run workflow**.
   Manual runs are always dry runs. Inspect the per-PR decisions in the summary.
4. To enable writes on scheduled runs, set the Actions repository variable
   `ECHOCAT_DEPENDABOT_APPLY` to `true`. Remove it to return subsequent runs to
   dry-run mode. Existing approvals and merges are unaffected.

### Changing the scanner

Edit the [TypeScript sources](automation/dependabot), then run `mise install`
and `mise run build` from the repository root. The build checks formatting,
linting and types, runs the tests, and bundles the scanner for Node. PRs,
including Dependabot updates, do not need to include the generated bundle.

[CI](.github/workflows/ci.yml) builds and tests each PR. On a push to `main`, the
[release workflow](.github/workflows/release.yml) runs `mise run build` again
and compares `dist/automations/index.js` with the committed copy.
If it changed, `echocat-bot` commits just that file to `main` using a token scoped
to this repository. Branch rules here must permit that push. The scheduled review
workflow runs the committed bundle directly.
