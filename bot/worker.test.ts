import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'bun:test';
import { Octokit } from '@octokit/rest';
import { dependabotId } from './review';
import worker, { processComment, type ReviewJob } from './worker';

const payload = {
    repository: { owner: { login: 'echocat' }, name: 'example', id: 123 },
    installation: { id: 2 },
    action: 'synchronize',
    pull_request: {
        user: { id: dependabotId },
        number: 1,
        head: { sha: 'head' },
    },
};
async function deliver(event: string, data: object, secret = 'test-secret') {
    const jobs: ReviewJob[] = [];
    const body = JSON.stringify(data);
    const signature = createHmac('sha256', secret).update(body).digest('hex');
    const result = await worker.fetch(
        new Request('https://worker.test/github', {
            method: 'POST',
            body,
            headers: {
                'x-hub-signature-256': `sha256=${signature}`,
                'x-github-event': event,
            },
        }),
        {
            APP_PRIVATE_KEY: '',
            WEBHOOK_SECRET: 'test-secret',
            REVIEWS: {
                async send(job) {
                    jobs.push(job);
                },
            },
        },
    );
    return { status: result.status, jobs };
}

test('only a new standalone PR command queues a review and acknowledges the evaluated comment', async () => {
    const data = {
        repository: payload.repository,
        installation: payload.installation,
        action: 'created',
        issue: { number: 42, pull_request: {} },
        comment: {
            id: 77,
            body: '@echocat-bot reconcile',
            user: { login: 'alice' },
        },
    };
    for (const changes of [
        { action: 'edited' },
        { issue: { number: 42 } },
        { comment: { ...data.comment, body: '> @echocat-bot reconcile' } },
    ]) {
        assert.deepEqual(
            await deliver('issue_comment', { ...data, ...changes }),
            { status: 204, jobs: [] },
        );
    }
    const { jobs, status } = await deliver('issue_comment', data);
    assert.equal(status, 202);
    const job = jobs[0];
    assert.ok(job && 'commentId' in job);
    let permission = 'read';
    let fail = false;
    const events: string[] = [];
    const api = new Octokit({
        request: {
            fetch: async (url: string, init: RequestInit) => {
                const path = new URL(url).pathname;
                if (path.endsWith('/collaborators/alice/permission'))
                    return Response.json({ permission });
                if (path.endsWith('/pulls/42')) {
                    if (fail) throw new Error('failed to fetch PR');
                    return Response.json({
                        head: { sha: 'current' },
                        state: 'closed',
                    });
                }
                assert.equal(
                    path,
                    '/repos/echocat/example/issues/comments/77/reactions',
                );
                assert.equal(init.method, 'POST');
                assert.deepEqual(JSON.parse(String(init.body)), {
                    content: '+1',
                });
                events.push('reaction');
                return Response.json({});
            },
        },
    });
    const run = () =>
        processComment(
            job,
            api,
            null,
            async () => api,
            (msg) => events.push(msg),
        );
    await run();
    assert.deepEqual(events.splice(0), [
        'ignored: reconcile command requires write access',
    ]);
    permission = 'write';
    await run();
    assert.deepEqual(events.splice(0), [
        'skip: not an open, non-draft Dependabot PR from this repo',
        'reaction',
    ]);
    fail = true;
    await assert.rejects(run);
    assert.deepEqual(events, []);
});

test('status posts one comment to the requested PR, even with live writes enabled', async () => {
    const result = await deliver('issue_comment', {
        ...payload,
        action: 'created',
        issue: { number: 42, pull_request: {} },
        comment: {
            id: 77,
            body: '@echocat-bot status',
            user: { login: 'alice' },
        },
    });
    const job = result.jobs[0];
    assert.ok(job && 'commentId' in job && job.command === 'status');
    const replies: string[] = [];
    const api = new Octokit({
        request: {
            fetch: async (url: string, init: RequestInit) => {
                const path = new URL(url).pathname;
                if (path.endsWith('/collaborators/alice/permission'))
                    return Response.json({ permission: 'write' });
                if (path.endsWith('/pulls/42'))
                    return Response.json({ state: 'closed' });
                assert.equal(path, '/repos/echocat/example/issues/42/comments');
                assert.equal(init.method, 'POST');
                replies.push(JSON.parse(String(init.body)).body);
                return Response.json({});
            },
        },
    });
    await processComment(
        job,
        api,
        async () => assert.fail('requested a review writer'),
        async () => api,
        () => {},
    );
    assert.equal(replies.length, 1);
    assert.match(replies[0], /Approval:.*No.*Merge:.*No/s);
    assert.match(replies[0], /not an open, non-draft Dependabot PR/);
});

test('only a completed workflow triggers a lookup for its exact head', async () => {
    const data = {
        repository: payload.repository,
        installation: payload.installation,
        workflow_run: { head_sha: 'recreated-head' },
    };
    for (const action of ['requested', 'in_progress']) {
        assert.deepEqual(await deliver('workflow_run', { ...data, action }), {
            status: 204,
            jobs: [],
        });
    }
    const completed = await deliver('workflow_run', {
        ...data,
        action: 'completed',
    });
    assert.deepEqual(completed, {
        status: 202,
        jobs: [
            {
                owner: 'echocat',
                repo: 'example',
                repoId: 123,
                installation: 2,
                sha: 'recreated-head',
                event: 'workflow_run.completed',
            },
        ],
    });
});
test('only signed, relevant events with an installation enter the queue', async () => {
    assert.deepEqual(await deliver('pull_request', payload, 'different'), {
        status: 401,
        jobs: [],
    });
    for (const data of [
        { installation: undefined },
        { action: 'closed' },
        { pull_request: { ...payload.pull_request, user: { id: 99 } } },
    ]) {
        assert.deepEqual(
            await deliver('pull_request', { ...payload, ...data }),
            { status: 204, jobs: [] },
        );
    }
    const job = {
        owner: 'echocat',
        repo: 'example',
        repoId: 123,
        installation: 2,
        sha: 'head',
    };
    assert.deepEqual(await deliver('pull_request', payload), {
        status: 202,
        jobs: [{ ...job, number: 1, event: 'pull_request.synchronize' }],
    });
    for (const event of ['check_run', 'check_suite', 'status']) {
        const data =
            event === 'status'
                ? { state: 'success', sha: 'head' }
                : { action: 'completed', [event]: { head_sha: 'head' } };
        assert.deepEqual(await deliver(event, { ...payload, ...data }), {
            status: 202,
            jobs: [
                {
                    ...job,
                    event:
                        event === 'status'
                            ? 'status.success'
                            : `${event}.completed`,
                },
            ],
        });
    }
    const other = await deliver('pull_request', {
        ...payload,
        repository: {
            ...payload.repository,
            id: 456,
            owner: { login: 'other' },
        },
        installation: { id: 3 },
    });
    assert.deepEqual(other.jobs, [
        {
            ...job,
            owner: 'other',
            repoId: 456,
            installation: 3,
            number: 1,
            event: 'pull_request.synchronize',
        },
    ]);
});
