import { appendFileSync } from 'node:fs';
import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import { dependabotId, type LogLevel, review } from './review';

const owner = 'echocat';
const apply = process.env.APPLY === 'true';
// The central repository is public. Don't expose private repo names, PR content,
// request bodies, or credentials through SDK error logging or the job summary.
const options = { log: { debug() {}, info() {}, warn() {}, error() {} } };
type Reference = { label: string; url?: string };

const colors: Record<LogLevel, number> = {
    INFO: 36,
    WARNING: 33,
    SUCCESS: 32,
    ERROR: 31,
};
const icons: Record<LogLevel, string> = {
    INFO: 'ℹ️',
    WARNING: '🟡',
    SUCCESS: '✅',
    ERROR: '🔴',
};

function report(text: string, ref?: Reference, level: LogLevel = 'INFO') {
    const time = new Date().toISOString();
    const color =
        !process.env.NO_COLOR &&
        (process.stdout.isTTY || process.env.GITHUB_ACTIONS === 'true');
    const status = `[${level.padEnd(7)}]`;
    const badge = color ? `\x1b[${colors[level]}m${status}\x1b[0m` : status;
    console.log(
        `${time} ${badge} ${ref ? `${ref.label}: ` : ''}${text}${ref?.url ? ` — ${ref.url}` : ''}`,
    );
    const label = ref?.url ? `[${ref.label}](${ref.url})` : ref?.label;
    if (process.env.GITHUB_STEP_SUMMARY)
        appendFileSync(
            process.env.GITHUB_STEP_SUMMARY,
            `- ${icons[level]} **${level}** \`${time}\` ${label ? `${label}: ` : ''}${text}\n`,
        );
}

function failure(where: Reference, err: unknown) {
    const status =
        err instanceof Error && 'status' in err
            ? Number(err.status)
            : undefined;
    report(`failed (GitHub status ${status || 'unknown'}).`, where, 'ERROR');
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
            const publicRepo =
                repo.private === false && repo.visibility !== 'internal';
            const repoRef = publicRepo
                ? { label: repo.full_name, url: repo.html_url }
                : { label: 'private repository' };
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
                    const prRef = publicRepo
                        ? {
                              label: `${repo.full_name}#${pr.number}`,
                              url: pr.html_url,
                          }
                        : repoRef;
                    try {
                        await review(
                            reader,
                            apply ? getWriter : null,
                            target,
                            pr.number,
                            (msg, level) => report(msg, prRef, level),
                        );
                    } catch (err) {
                        failure(prRef, err);
                    }
                }
            } catch (err) {
                failure(repoRef, err);
            } finally {
                if (writer)
                    await writer.rest.apps.revokeInstallationAccessToken();
            }
        }
        report(`Scanned ${candidates} open Dependabot PR(s).`);
    } finally {
        await reader.rest.apps.revokeInstallationAccessToken();
    }
}

report(`Dependabot review: ${apply ? 'live' : 'dry run'}`);
if (!process.env.APP_PRIVATE_KEY) {
    report(
        'Missing Actions secret: ECHOCAT_BOT_PRIVATE_KEY.',
        undefined,
        'ERROR',
    );
    process.exitCode = 1;
} else {
    void scan().catch((err) => failure({ label: 'installation scan' }, err));
}
