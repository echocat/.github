import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { Octokit } from '@octokit/rest';
import { commitDecision, dependabotId, review } from './review';
import { type Job, processJob } from './worker';

const target = { owner: 'echocat', repo: 'example' };
const repo = { id: 123, full_name: 'echocat/example' };
const approval = {
    state: 'APPROVED',
    user: { login: 'echocat-bot[bot]' },
    commit_id: 'head',
};
const pr = {
    user: { id: dependabotId },
    state: 'open',
    draft: false,
    node_id: 'PR_1',
    head: { repo, sha: 'head' },
    base: { repo, ref: 'release/1', sha: 'base' },
    commits: 1,
    mergeable: true,
    mergeable_state: 'clean',
};
function commit(...types: string[]) {
    const deps = types
        .map((t, i) => `- dependency-name: pkg${i}\n  update-type: ${t}`)
        .join('\n');
    return {
        sha: 'head',
        author: pr.user,
        committer: { login: 'web-flow' },
        commit: {
            message: `Bump dependencies\n\n---\nupdated-dependencies:\n${deps}\n...\n\nSigned-off-by: dependabot[bot]`,
            verification: { verified: true, reason: 'valid' },
        },
    };
}
const minor = 'version-update:semver-minor',
    patch = 'version-update:semver-patch';

test('excluded repository is skipped before reading the PR or requesting write access', async () => {
    const api = new Octokit({
        request: { fetch: () => assert.fail('unexpected API request') },
    });
    const messages: string[] = [];
    await review(
        api,
        async () => assert.fail('unexpected write access'),
        { owner: 'echocat', repo: '.GitHub' },
        1,
        (msg) => messages.push(msg),
    );
    assert.deepEqual(messages, [
        'skip: repository excluded from automated review and merge',
    ]);
});

test('every dependency of every verified commit must qualify', () => {
    assert.equal(commitDecision(pr, [commit(minor, patch)]), null);
    for (const c of [
        commit(minor, 'version-update:semver-major'),
        commit(patch, ''),
        commit(),
    ]) {
        assert.ok(commitDecision(pr, [c]));
    }
    const foreign = { ...commit(minor), author: { id: 1 } };
    assert.ok(commitDecision({ ...pr, commits: 2 }, [foreign, commit(patch)]));
    const unsigned = commit(patch);
    unsigned.commit.verification.verified = false;
    assert.ok(commitDecision(pr, [unsigned]));
    for (const message of [
        'Bump x from 1.1 to 1.2',
        '---\nupdated-dependencies:\n[\n...',
    ]) {
        const c = commit(patch);
        c.commit.message = message;
        assert.ok(commitDecision(pr, [c]));
    }
    assert.ok(commitDecision({ ...pr, commits: 2 }, [commit(patch)]));
    assert.ok(commitDecision(pr, [{ ...commit(patch), sha: 'new' }]));
});

// Exercise the complete decision path with a read-only API and a separate writer.
type Scenario = {
    job?: Job;
    apply?: boolean;
    optedIn?: boolean;
    classic?: string[];
    rules?: {
        type: string;
        parameters: { required_status_checks: { context: string }[] };
    }[];
    reviews?: { state: string; user: { login: string }; commit_id: string }[];
    snapshots?: (Omit<typeof pr, 'mergeable'> & {
        mergeable: boolean | null;
    })[];
    commits?: ReturnType<typeof commit>[];
    comparison?: { status: string; behind_by: number };
    mergeError?: number;
};
async function run({
    job,
    apply = true,
    optedIn = true,
    classic = [],
    rules = [],
    reviews = [],
    snapshots = [pr],
    commits = [commit(patch)],
    comparison = { status: 'ahead', behind_by: 0 },
    mergeError,
}: Scenario = {}) {
    const writes: Record<string, unknown>[] = [],
        messages: string[] = [];
    const api = new Octokit({
        request: {
            fetch: async (url: string, init: RequestInit) => {
                const path = decodeURIComponent(new URL(url).pathname);
                if (path.endsWith('/graphql')) {
                    assert.equal(
                        JSON.parse(String(init.body)).variables.ref,
                        'refs/heads/release/1',
                    );
                    return Response.json({
                        data: {
                            repository: {
                                autoMergeAllowed: optedIn,
                                squashMergeAllowed: true,
                                ref: {
                                    branchProtectionRule: {
                                        requiresStatusChecks: !!classic.length,
                                        requiredStatusCheckContexts: classic,
                                    },
                                },
                            },
                        },
                    });
                }
                assert.equal(init.method, 'GET');
                if (path.endsWith('/commits/head/pulls'))
                    return Response.json([{ ...pr, number: 1 }]);
                if (path.endsWith('/pulls/1'))
                    return Response.json(
                        snapshots.length > 1 ? snapshots.shift() : snapshots[0],
                    );
                if (path.endsWith('/commits')) return Response.json(commits);
                if (path.endsWith('/reviews')) return Response.json(reviews);
                if (path.endsWith('/rules/branches/release/1'))
                    return Response.json(rules);
                if (path.endsWith('/compare/base...head'))
                    return Response.json(comparison);
                throw new Error(`Unexpected read: ${path}`);
            },
        },
    });
    const writer = new Octokit({
        log: { debug() {}, info() {}, warn() {}, error() {} },
        request: {
            fetch: async (url: string, init: RequestInit) => {
                const path = new URL(url).pathname;
                assert.equal(
                    path,
                    `/repos/echocat/example/pulls/1/${init.method === 'PUT' ? 'merge' : 'reviews'}`,
                );
                writes.push({
                    ...target,
                    pull_number: 1,
                    ...JSON.parse(String(init.body)),
                });
                return init.method === 'PUT' && mergeError
                    ? Response.json(
                          { message: 'Rejected' },
                          { status: mergeError },
                      )
                    : Response.json({ merged: true });
            },
        },
    });
    const getWriter = apply ? async () => writer : null;
    const report = (msg: string) => messages.push(msg);
    if (job) await processJob(job, api, getWriter, report);
    else await review(api, getWriter, target, 1, report);
    return { writes, messages };
}

test('push waits for CI; completed check revisits the same SHA, not a newer head', async () => {
    const job = {
        owner: target.owner,
        repo: target.repo,
        repoId: 123,
        installation: 2,
        sha: 'head',
    };
    const pushed = await run({
        job: { ...job, number: 1 },
        classic: ['ci'],
        snapshots: [{ ...pr, mergeable_state: 'blocked' }],
    });
    assert.deepEqual(
        pushed.writes.map((w) => w.event),
        ['APPROVE'],
    );
    const completed = await run({ job, classic: ['ci'], reviews: [approval] });
    assert.deepEqual(
        completed.writes.map((w) => w.sha),
        ['head'],
    );
    for (const snapshot of [
        { ...pr, state: 'closed' },
        { ...pr, head: { ...pr.head, sha: 'other' } },
    ]) {
        assert.deepEqual(
            (await run({ job, snapshots: [snapshot] })).writes,
            [],
        );
    }
});

test('approval independent of repo opt-in and required checks', async () => {
    for (const options of [
        {},
        {
            classic: ['build'],
            reviews: [{ ...approval, commit_id: 'previous' }],
        },
        { optedIn: false, classic: ['build'] },
        {
            rules: [
                {
                    type: 'required_status_checks',
                    parameters: { required_status_checks: [] },
                },
            ],
        },
    ]) {
        const { writes } = await run(options);
        assert.deepEqual(writes, [
            { ...target, pull_number: 1, commit_id: 'head', event: 'APPROVE' },
        ]);
    }
});

test('active rulesets and classic protection qualify; merge is head-bound', async () => {
    for (const options of [
        { classic: ['build'] },
        {
            rules: [
                {
                    type: 'required_status_checks',
                    parameters: {
                        required_status_checks: [{ context: 'build' }],
                    },
                },
            ],
        },
    ]) {
        const { writes } = await run({ ...options, reviews: [approval] });
        assert.deepEqual(writes, [
            {
                ...target,
                pull_number: 1,
                sha: 'head',
                merge_method: 'squash',
            },
        ]);
    }
});

test('dry run stops at the first missing action without writes', async () => {
    const options = { classic: ['ci'], apply: false };
    assert.deepEqual(await run(options), {
        writes: [],
        messages: ['ready to approve; but skipped because APPLY = false'],
    });
    assert.deepEqual(await run({ ...options, reviews: [approval] }), {
        writes: [],
        messages: [
            'already approved on this commit',
            'ready to merge (squash); but skipped because APPLY = false',
        ],
    });
});

test('no duplicate review; respect dismissals even if otherwise mergeable', async () => {
    for (const state of ['APPROVED', 'DISMISSED']) {
        const reviews = [
            { state, user: { login: 'echocat-bot[bot]' }, commit_id: 'head' },
        ];
        const { writes } = await run({ reviews, classic: ['ci'] });
        assert.equal(writes.length, state === 'APPROVED' ? 1 : 0);
        if (writes.length) assert.equal(writes[0].sha, 'head');
    }
});

test('wait when conflicted, blocked, checking, or behind even with loose protection', async () => {
    for (const options of [
        ...['dirty', 'blocked', 'unstable', 'unknown', 'behind'].map(
            (mergeable_state) => ({ snapshots: [{ ...pr, mergeable_state }] }),
        ),
        { snapshots: [{ ...pr, mergeable: null }] },
        { comparison: { status: 'diverged', behind_by: 1 } },
    ]) {
        const { writes, messages } = await run({
            classic: ['ci'],
            reviews: [approval],
            ...options,
        });
        assert.equal(writes.length, 0);
        assert.match(messages.at(-1) ?? '', /^wait:/);
    }
});

test('a concurrent update or rejected merge is never reported as merged', async () => {
    for (const mergeError of [405, 409]) {
        const { messages } = await run({
            classic: ['ci'],
            reviews: [approval],
            mergeError,
        });
        assert.match(messages.at(-1) ?? '', /^wait: GitHub declined/);
    }
});

test('do not write on a fork, foreign PR, major update or after a changed snapshot', async () => {
    for (const options of [
        {
            snapshots: [
                { ...pr, head: { repo: { ...repo, id: 99 }, sha: 'head' } },
            ],
        },
        { snapshots: [{ ...pr, user: { id: 1 } }] },
        { commits: [commit('version-update:semver-major')] },
        { snapshots: [pr, { ...pr, head: { repo, sha: 'new' } }] },
    ]) {
        assert.deepEqual((await run(options)).writes, []);
    }
    const { writes } = await run({
        classic: ['ci'],
        reviews: [approval],
        snapshots: [pr, { ...pr, base: { ...pr.base, ref: 'other' } }],
    });
    assert.equal(writes.length, 0);
});
