import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { Octokit } from '@octokit/rest';
import { lockfileDecision, qualifies } from './lockfile';
import { commitDecision, dependabotId } from './review';

const name = 'cross-spawn';
const expected = new Map([[name, '7.1.2']]);
function lock(version: string, extra = {}) {
    return {
        lockfileVersion: 3,
        packages: {
            '': { name: 'app' },
            'node_modules/cross-spawn': {
                version,
                resolved: `https://registry.npmjs.org/cross-spawn/-/cross-spawn-${version}.tgz`,
                integrity: 'sha512-' + 'A'.repeat(86) + '==',
                ...extra,
            },
        },
    };
}

test('missing signed update-type: compare the only changed lockfile at merge-base and head', async () => {
    const pr = {
        changed_files: 1,
        commits: 1,
        head: { sha: 'head' },
        base: { sha: 'base' },
    };
    const decision = commitDecision(pr, [
        {
            sha: 'head',
            author: { id: dependabotId },
            committer: { login: 'web-flow' },
            commit: {
                verification: { verified: true, reason: 'valid' },
                message:
                    'Bump dependency\n---\nupdated-dependencies:\n- dependency-name: cross-spawn\n  dependency-version: 7.1.2\n  dependency-type: indirect\n...',
            },
        },
    ]);
    assert.ok(decision instanceof Map);
    let anotherFile = false;
    const api = new Octokit({
        request: {
            fetch: async (url: string) => {
                const { pathname, searchParams } = new URL(url);
                if (pathname.endsWith('/compare/base...head')) {
                    const files = [
                        { filename: 'package-lock.json', status: 'modified' },
                    ];
                    if (anotherFile)
                        files.push({
                            filename: 'index.js',
                            status: 'modified',
                        });
                    return Response.json({
                        files,
                        merge_base_commit: { sha: 'ancestor' },
                    });
                }
                assert.ok(pathname.endsWith('/contents/package-lock.json'));
                const ref = searchParams.get('ref');
                assert.ok(ref === 'head' || ref === 'ancestor');
                return Response.json({
                    type: 'file',
                    encoding: 'base64',
                    content: Buffer.from(
                        JSON.stringify(
                            lock(ref === 'head' ? '7.1.2' : '7.0.6'),
                        ),
                    ).toString('base64'),
                });
            },
        },
    });
    const check = () =>
        lockfileDecision(api, { owner: 'org', repo: 'repo' }, pr, decision);
    assert.equal(await check(), null);
    anotherFile = true;
    assert.ok(await check());
});

test('ambiguous, non-registry and non-patch/minor lockfile changes do not qualify', () => {
    for (const version of ['8.0.0', '7.0.5', '7.0.6', '7.2.0-beta.1']) {
        assert.equal(
            qualifies(lock('7.0.6'), lock(version), new Map([[name, version]])),
            false,
        );
    }
    assert.ok(qualifies(lock('7.1.1'), lock('7.1.2'), expected));
    assert.equal(
        qualifies(lock('7.0.6'), lock('7.1.2'), new Map([['other', '7.1.2']])),
        false,
    );
    for (const extra of [
        { resolved: 'https://other.invalid/pkg.tgz' },
        { hasInstallScript: true },
    ]) {
        assert.equal(
            qualifies(lock('7.0.6'), lock('7.1.2', extra), expected),
            false,
        );
    }
});
