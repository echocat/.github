import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { Octokit } from '@octokit/rest';
import { scanPage } from './reconcile';
import { dependabotId } from './review';

test('reconciliation follows installation access and queues only eligible open PR heads', async () => {
    const repo = { name: 'example', owner: { login: 'other-org' }, id: 7 };
    const pr = {
        user: { id: dependabotId },
        draft: false,
        number: 9,
        head: { repo, sha: 'current' },
    };
    const api = new Octokit({
        request: {
            fetch: async (url: string) => {
                const { pathname, searchParams } = new URL(url);
                switch (pathname) {
                    case '/app/installations':
                        return Response.json(
                            [{ id: 8 }, { id: 1, suspended_at: 'yesterday' }],
                            {
                                headers: {
                                    link: '<https://api.github.com/app/installations?page=2>; rel="next"',
                                },
                            },
                        );
                    case '/installation/repositories':
                        return Response.json({
                            repositories: [
                                repo,
                                { ...repo, archived: true },
                                { ...repo, disabled: true },
                            ],
                        });
                    case '/repos/other-org/example/pulls':
                        assert.equal(searchParams.get('state'), 'open');
                        return Response.json([
                            pr,
                            { ...pr, draft: true },
                            { ...pr, user: { id: 1 } },
                            { ...pr, head: { repo: null } },
                        ]);
                    default:
                        throw new Error(`unexpected request: ${pathname}`);
                }
            },
        },
    });
    const repos = { scan: 'repositories' as const, installation: 8, page: 1 };
    const pulls = {
        scan: 'pulls' as const,
        installation: 8,
        owner: 'other-org',
        repo: 'example',
        repoId: 7,
        page: 1,
    };
    assert.deepEqual(await scanPage({ scan: 'installations', page: 1 }, api), [
        repos,
        { scan: 'installations', page: 2 },
    ]);
    assert.deepEqual(await scanPage(repos, api), [pulls]);
    assert.deepEqual(await scanPage(pulls, api), [
        {
            installation: 8,
            owner: 'other-org',
            repo: 'example',
            repoId: 7,
            number: 9,
            sha: 'current',
            event: 'scheduled.reconcile',
        },
    ]);
});
