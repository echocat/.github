import { appendFileSync } from 'node:fs';
import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import { dependabotId, review } from './review';

const owner = 'echocat';
const apply = process.env.APPLY === 'true';
// The central repository is public. Don't expose private repo names, PR content,
// request bodies, or credentials through SDK error logging or the job summary.
const options = { log: { debug() {}, info() {}, warn() {}, error() {} } };
function report(text: string) {
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY)
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

function failure(where: string, err: unknown) {
    const status =
        err instanceof Error && 'status' in err
            ? Number(err.status)
            : undefined;
    report(`- ${where}: failed (GitHub status ${status || 'unknown'}).`);
    process.exitCode = 1;
}

async function scan() {
    const app = new Octokit({
        ...options,
        authStrategy: createAppAuth,
        auth: {
            appId: 'Iv23libH9uwZkqbt3xir',
            privateKey: process.env.APP_PRIVATE_KEY,
        },
    });
    const { data: installation } = await app.rest.apps.getOrgInstallation({
        org: owner,
    });
    type TokenOptions = Parameters<
        typeof app.rest.apps.createInstallationAccessToken
    >[0];
    const tokenFor = async (
        permissions: NonNullable<TokenOptions>['permissions'],
        repository_ids?: number[],
    ) => {
        const { data } = await app.rest.apps.createInstallationAccessToken({
            installation_id: installation.id,
            permissions,
            repository_ids,
        });
        return new Octokit({ ...options, auth: data.token });
    };
    const reader = await tokenFor({
        pull_requests: 'read',
        contents: 'read',
        administration: 'read',
    });
    let candidates = 0;
    try {
        const repos = await reader.paginate(
            reader.rest.apps.listReposAccessibleToInstallation,
            { per_page: 100 },
        );
        for (const repo of repos) {
            if (repo.owner.login !== owner || repo.archived || repo.disabled)
                continue;
            const target = { owner, repo: repo.name };
            const label =
                repo.private === false ? repo.full_name : 'private repository';
            let writer: InstanceType<typeof Octokit> | undefined;
            const getWriter = async () =>
                (writer ??= await tokenFor(
                    { pull_requests: 'write', contents: 'write' },
                    [repo.id],
                ));
            try {
                const prs = await reader.paginate(reader.rest.pulls.list, {
                    ...target,
                    state: 'open',
                    per_page: 100,
                });
                for (const pr of prs.filter(
                    (p) => p.user?.id === dependabotId,
                )) {
                    candidates++;
                    const id =
                        repo.private === false
                            ? `${label}#${pr.number}`
                            : label;
                    try {
                        await review(
                            reader,
                            apply ? getWriter : null,
                            target,
                            pr.number,
                            (msg) => report(`- ${id}: ${msg}`),
                        );
                    } catch (err) {
                        failure(id, err);
                    }
                }
            } catch (err) {
                failure(label, err);
            } finally {
                if (writer)
                    await writer.rest.apps.revokeInstallationAccessToken();
            }
        }
        report(`\nScanned ${candidates} open Dependabot PR(s).`);
    } finally {
        await reader.rest.apps.revokeInstallationAccessToken();
    }
}

report(`## Dependabot review: ${apply ? 'live' : 'dry run'}\n`);
if (!process.env.APP_PRIVATE_KEY) {
    report('Missing Actions secret: ECHOCAT_BOT_PRIVATE_KEY.');
    process.exitCode = 1;
} else {
    void scan().catch((err) => failure('installation scan', err));
}
