import { parse } from 'yaml';
import type { Octokit } from '@octokit/rest';
import { lockfileDecision } from './lockfile';

type Target = { owner: string; repo: string };
type Client = InstanceType<typeof Octokit>;
type Pull = Awaited<ReturnType<Client['rest']['pulls']['get']>>['data'];
type CommitEvidence = {
    sha: string;
    author: { id?: number } | null;
    committer: { login?: string } | null;
    commit: {
        message: string;
        verification?: { verified: boolean; reason: string };
    };
};
type Policy =
    | { method: 'squash' | 'merge' | 'rebase'; reason?: never }
    | { reason: string; method?: never };
type RepositoryPolicy = {
    autoMergeAllowed: boolean;
    squashMergeAllowed: boolean;
    mergeCommitAllowed: boolean;
    rebaseMergeAllowed: boolean;
    ref: {
        branchProtectionRule: {
            requiresStatusChecks: boolean;
            requiredStatusCheckContexts: string[];
        } | null;
    } | null;
};

export const dependabotId = 49699333;
// Exact, lowercase owner/repo names whose updates require human review.
const excludedRepositories = new Set(['echocat/.github']);
export type LogLevel = 'INFO' | 'WARNING' | 'SUCCESS' | 'ERROR';
const allowed = new Set([
    'version-update:semver-minor',
    'version-update:semver-patch',
]);

export function commitDecision(
    pr: { commits: number; head: { sha: string } },
    commits: CommitEvidence[],
) {
    if (
        !commits.length ||
        commits.length !== pr.commits ||
        commits.at(-1)?.sha !== pr.head.sha
    ) {
        return 'incomplete commit list or changed head';
    }
    const expected = new Map<string, string | undefined>();
    let needsLockfile = false;
    for (const { author, committer, commit } of commits) {
        if (
            author?.id !== dependabotId ||
            committer?.login !== 'web-flow' ||
            commit.verification?.verified !== true ||
            commit.verification.reason !== 'valid'
        ) {
            return 'commit is not a verified GitHub-created Dependabot commit';
        }
        // Only the machine-readable YAML trailer in the signed commit, never the PR body.
        const blocks = [
            ...commit.message.matchAll(
                /^---\n(updated-dependencies:\n[\s\S]*?)^\.\.\.$/gm,
            ),
        ];
        if (blocks.length !== 1)
            return 'missing or ambiguous Dependabot metadata';
        let deps: unknown;
        try {
            deps = parse(blocks[0][1], { maxAliasCount: 0 })[
                'updated-dependencies'
            ];
        } catch {
            return 'invalid Dependabot metadata';
        }
        if (!Array.isArray(deps) || !deps.length)
            return 'major or unclassified dependency update';
        for (const d of deps) {
            const name = d?.['dependency-name'];
            if (typeof name !== 'string' || !name)
                return 'missing dependency name';
            if (Object.hasOwn(d, 'update-type')) {
                if (!allowed.has(d['update-type']))
                    return 'major or unclassified dependency update';
            } else {
                needsLockfile = true;
            }
            expected.set(name, d['dependency-version']);
        }
    }
    return needsLockfile ? expected : null;
}

const repositoryPolicy = `query($owner:String!, $repo:String!, $ref:String!) {
  repository(owner:$owner, name:$repo) {
    autoMergeAllowed squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
    ref(qualifiedName:$ref) { branchProtectionRule { requiresStatusChecks requiredStatusCheckContexts } }
  }
}`;

export async function mergePolicy(
    api: Client,
    target: Target,
    branch: string,
): Promise<Policy> {
    const { repository: r } = await api.graphql<{
        repository: RepositoryPolicy;
    }>(repositoryPolicy, { ...target, ref: `refs/heads/${branch}` });
    if (!r?.autoMergeAllowed)
        return { reason: 'repo has not enabled Allow auto-merge' };
    if (!r.ref) return { reason: 'target branch missing' };
    const rule = r.ref.branchProtectionRule;
    const classic =
        rule?.requiresStatusChecks &&
        rule.requiredStatusCheckContexts?.some(Boolean);
    if (!classic) {
        // Effective, active rulesets for this exact branch, including inherited rules.
        const rules = await api.paginate(api.rest.repos.getBranchRules, {
            ...target,
            branch,
            per_page: 100,
        });
        if (
            !rules.some(
                (r) =>
                    r.type === 'required_status_checks' &&
                    r.parameters?.required_status_checks?.some(
                        (check) => check.context,
                    ),
            )
        ) {
            return { reason: 'no required status check on target branch' };
        }
    }
    if (r.squashMergeAllowed) return { method: 'squash' };
    if (r.mergeCommitAllowed) return { method: 'merge' };
    if (r.rebaseMergeAllowed) return { method: 'rebase' };
    return { reason: 'no supported merge method' };
}

type Decision =
    | { action: 'skip' | 'wait'; message: string; level?: LogLevel }
    | { action: 'approve'; sha: string }
    | { action: 'merge'; sha: string; method: 'merge' | 'squash' | 'rebase' };

async function evaluate(
    api: Client,
    target: Target,
    number: number,
    expectedHead?: string,
): Promise<Decision> {
    if (
        excludedRepositories.has(`${target.owner}/${target.repo}`.toLowerCase())
    ) {
        return {
            action: 'skip',
            message:
                'skip: repository excluded from automated review and merge',
        };
    }
    const params = { ...target, pull_number: number };
    const getPR = async () => (await api.rest.pulls.get(params)).data;
    const pr = await getPR();
    if (expectedHead && pr.head.sha !== expectedHead)
        return {
            action: 'skip',
            message: 'skip: delivery is for a previous head',
        };
    const eligible = (p: Pull) =>
        p.state === 'open' &&
        p.draft === false &&
        p.user?.id === dependabotId &&
        p.base.repo?.full_name === `${target.owner}/${target.repo}` &&
        p.head.repo?.id === p.base.repo.id;
    if (!eligible(pr))
        return {
            action: 'skip',
            message:
                'skip: not an open, non-draft Dependabot PR from this repo',
        };
    const commits = await api.paginate(api.rest.pulls.listCommits, {
        ...params,
        per_page: 100,
    });
    const decision = commitDecision(pr, commits);
    const skip =
        decision instanceof Map
            ? await lockfileDecision(api, target, pr, decision)
            : decision;
    if (skip)
        return { action: 'skip', message: `skip: ${skip}`, level: 'WARNING' };

    const sha = pr.head.sha;
    const unchanged = (p: Pull) =>
        eligible(p) && p.head.sha === sha && p.base.ref === pr.base.ref;
    const reviews = await api.paginate(api.rest.pulls.listReviews, {
        ...params,
        per_page: 100,
    });
    const own = reviews.filter(
        (r) => r.user?.login === 'echocat-bot[bot]' && r.commit_id === sha,
    );
    if (own.some((r) => r.state === 'DISMISSED'))
        return {
            action: 'skip',
            message: 'skip: bot review dismissed on this commit',
        };
    if (!own.some((r) => r.state === 'APPROVED')) {
        if (!unchanged(await getPR()))
            return {
                action: 'skip',
                message: 'skip: PR changed before approval',
            };
        return { action: 'approve', sha };
    }

    const { method, reason } = await mergePolicy(api, target, pr.base.ref);
    if (!method) return { action: 'wait', message: `no merge: ${reason}` };
    const current = await getPR();
    if (!unchanged(current))
        return { action: 'skip', message: 'skip merge: PR changed' };
    if (current.mergeable !== true || current.mergeable_state !== 'clean') {
        return {
            action: 'wait',
            message: `wait: merge status is ${current.mergeable_state ?? 'unknown'}`,
        };
    }
    // A loose (non-strict) required check can be green even on a stale branch.
    const { data: comparison } =
        await api.rest.repos.compareCommitsWithBasehead({
            ...target,
            basehead: `${current.base.sha}...${sha}`,
            per_page: 1,
        });
    if (comparison.status !== 'ahead' || comparison.behind_by !== 0)
        return {
            action: 'wait',
            message: 'wait: head is not ahead of the current base',
        };
    return { action: 'merge', sha, method };
}

export async function reviewStatus(
    api: Client,
    target: Target,
    number: number,
) {
    const decision = await evaluate(api, target, number);
    switch (decision.action) {
        case 'skip':
            return `**Approval:** No. **Merge:** No.\n\nReason: ${decision.message}`;
        case 'approve':
            return `**Approval:** Would approve \`${decision.sha}\`.\n\n**Merge:** Not yet. The bot checks merge eligibility on a later event once its approval is visible.`;
        case 'wait':
            return `**Approval:** Already approved on this commit.\n\n**Merge:** No. ${decision.message}`;
        case 'merge':
            return `**Approval:** Already approved on \`${decision.sha}\`.\n\n**Merge:** Would merge (${decision.method}).`;
    }
}

export async function review(
    api: Client,
    getWriter: (() => Promise<Client>) | null,
    target: Target,
    number: number,
    report: (text: string, level?: LogLevel) => void,
    expectedHead?: string,
) {
    const decision = await evaluate(api, target, number, expectedHead);
    const params = { ...target, pull_number: number };
    if (decision.action === 'skip')
        return report(decision.message, decision.level);
    if (decision.action === 'approve') {
        if (getWriter)
            await (await getWriter()).rest.pulls.createReview({
                ...params,
                commit_id: decision.sha,
                event: 'APPROVE',
            });
        return report(
            getWriter
                ? 'approved'
                : 'ready to approve; but skipped because APPLY = false',
            getWriter ? 'SUCCESS' : 'INFO',
        );
    }
    report('already approved on this commit');
    if (decision.action !== 'merge') return report(decision.message);
    const { method, sha } = decision;
    if (!getWriter)
        return report(
            `ready to merge (${method}); but skipped because APPLY = false`,
        );
    const writer = await getWriter();
    try {
        const { data } = await writer.rest.pulls.merge({
            ...params,
            sha,
            merge_method: method,
        });
        report(
            data.merged === true
                ? `merged (${method})`
                : 'wait: GitHub did not merge',
            data.merged === true ? 'SUCCESS' : 'INFO',
        );
    } catch (err) {
        // A push, failing check or new review can invalidate the decision before the write.
        if (
            !(err instanceof Error) ||
            !('status' in err) ||
            (err.status !== 405 && err.status !== 409)
        )
            throw err;
        report(`wait: GitHub declined the merge (${err.status})`);
    }
}
