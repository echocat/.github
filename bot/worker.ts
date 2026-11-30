import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import { type ScanPage, scanPage } from './reconcile';
import { dependabotId, type LogLevel, review } from './review';

type Delivery = {
    action?: string;
    repository?: {
        owner: { login: string };
        name: string;
        id: number;
        archived: boolean;
        disabled: boolean;
    };
    installation?: { id: number };
    pull_request?: {
        number: number;
        user: { id: number };
        head: { sha: string };
    };
    check_run?: { head_sha: string };
    check_suite?: { head_sha: string };
    workflow_run?: { head_sha: string };
    sha?: string;
    state?: string;
};
export type Job = {
    event?: string; // Absent on messages queued before event logging was deployed.
    owner: string;
    repo: string;
    repoId: number;
    installation: number;
    sha: string;
    number?: number;
};
type Env = {
    APP_PRIVATE_KEY: string;
    WEBHOOK_SECRET: string;
    APPLY?: string;
    REVIEWS: { send(job: Job): Promise<void> };
};

function githubUrl(owner?: string, repo?: string, number?: number) {
    if (owner && repo)
        return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${number ? `/pull/${number}` : ''}`;
}

function handler(job: Job) {
    return job.number ? 'dependabot-pr-review' : 'dependabot-commit-lookup';
}

function jobFor(event: string | null, d: Delivery): Job | string {
    const r = d.repository;
    if (
        !r?.owner.login ||
        !r.id ||
        r.archived ||
        r.disabled ||
        !d.installation?.id
    )
        return 'missing installation or inactive/missing repository';
    const job = {
        owner: r.owner.login,
        repo: r.name,
        repoId: r.id,
        installation: d.installation.id,
    };
    let sha: string | undefined;
    switch (event) {
        case 'pull_request':
        case 'pull_request_review': {
            const actions =
                event === 'pull_request'
                    ? [
                          'opened',
                          'reopened',
                          'ready_for_review',
                          'synchronize',
                          'edited',
                      ]
                    : ['submitted', 'dismissed'];
            const pr = d.pull_request;
            if (
                actions.includes(d.action ?? '') &&
                pr?.user.id === dependabotId &&
                pr.number &&
                pr.head.sha
            )
                return { ...job, number: pr.number, sha: pr.head.sha };
            return actions.includes(d.action ?? '')
                ? 'not a Dependabot PR with a head SHA'
                : 'unsupported PR action';
        }
        case 'check_run':
            if (d.action === 'completed') sha = d.check_run?.head_sha;
            break;
        case 'check_suite':
            if (d.action === 'completed') sha = d.check_suite?.head_sha;
            break;
        case 'workflow_run':
            if (d.action === 'completed') sha = d.workflow_run?.head_sha;
            break;
        case 'status':
            if (d.state !== 'pending') sha = d.sha;
            break;
    }
    if (sha) return { ...job, sha };
    return 'no handler for this event, state or action with a commit SHA';
}

async function webhook(request: Request, env: Env) {
    if (new URL(request.url).pathname !== '/github')
        return new Response(null, { status: 404 });
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    if (!env.WEBHOOK_SECRET) return new Response(null, { status: 503 });
    const sig = /^sha256=([a-f0-9]{64})$/.exec(
        request.headers.get('x-hub-signature-256') ?? '',
    );
    if (!sig) return new Response(null, { status: 401 });
    const body = await request.arrayBuffer();
    const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(env.WEBHOOK_SECRET),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['verify'],
    );
    const signature = Uint8Array.from(sig[1].match(/../g) ?? [], (v) =>
        Number.parseInt(v, 16),
    );
    if (!(await crypto.subtle.verify('HMAC', key, signature, body)))
        return new Response(null, { status: 401 });
    const event = request.headers.get('x-github-event');
    const data: Delivery = JSON.parse(new TextDecoder().decode(body));
    const detail = event === 'status' ? data.state : data.action;
    const context = {
        event: [event ?? 'unknown', detail].filter(Boolean).join('.'),
        url: githubUrl(
            data.repository?.owner.login,
            data.repository?.name,
            data.pull_request?.number,
        ),
    };
    if (event === 'ping') {
        console.info({ ...context, message: 'handled', handler: 'ping' });
        return new Response('pong');
    }
    const job = jobFor(event, data);
    if (typeof job === 'string') {
        console.info({ ...context, message: 'ignored', reason: job });
        return new Response(null, { status: 204 });
    }
    try {
        await env.REVIEWS.send({ ...job, event: context.event });
    } catch (err) {
        console.error({
            ...context,
            message: 'enqueue failed',
            handler: handler(job),
        });
        throw err;
    }
    console.info({ ...context, message: 'queued', handler: handler(job) });
    return new Response(null, { status: 202 });
}

type Client = InstanceType<typeof Octokit>;
export async function processJob(
    job: Job,
    reader: Client,
    writer: (() => Promise<Client>) | null,
    report: (msg: string, level?: LogLevel, number?: number) => void,
) {
    const target = { owner: job.owner, repo: job.repo };
    const numbers = job.number
        ? [job.number]
        : (
              await reader.paginate(
                  reader.rest.repos.listPullRequestsAssociatedWithCommit,
                  { ...target, commit_sha: job.sha, per_page: 100 },
              )
          )
              .filter(
                  (pr) =>
                      pr.state === 'open' &&
                      pr.user?.id === dependabotId &&
                      pr.head.sha === job.sha,
              )
              .map((pr) => pr.number);
    if (!numbers.length)
        report('ignored: no open Dependabot PR with this head SHA');
    for (const number of numbers)
        await review(
            reader,
            writer,
            target,
            number,
            (msg, level) => report(msg, level, number),
            job.sha,
        );
}

const log = { debug() {}, info() {}, warn() {}, error() {} };
function appClient(env: Env) {
    return new Octokit({
        log,
        authStrategy: createAppAuth,
        auth: {
            appId: 'Iv23libH9uwZkqbt3xir',
            privateKey: env.APP_PRIVATE_KEY,
        },
    });
}

type ScanEnv = Env & {
    REVIEWS: { sendBatch(messages: { body: ScanPage | Job }[]): Promise<void> };
};

async function consumePage(task: ScanPage, env: ScanEnv) {
    const app = appClient(env);
    let api = app;
    if (task.scan !== 'installations') {
        const { data } = await app.rest.apps.createInstallationAccessToken({
            installation_id: task.installation,
            permissions:
                task.scan === 'pulls'
                    ? { pull_requests: 'read' }
                    : { metadata: 'read' },
            repository_ids: task.scan === 'pulls' ? [task.repoId] : undefined,
        });
        api = new Octokit({ log, auth: data.token });
    }
    try {
        const jobs = await scanPage(task, api);
        if (jobs.length)
            await env.REVIEWS.sendBatch(jobs.map((body) => ({ body })));
        console.info({
            event: 'scheduled.reconcile',
            ...task,
            queued: jobs.length,
        });
    } finally {
        if (api !== app) await api.rest.apps.revokeInstallationAccessToken();
    }
}

async function consume(job: Job, env: Env) {
    const app = appClient(env);
    const token = async (write: boolean) => {
        const { data } = await app.rest.apps.createInstallationAccessToken({
            installation_id: job.installation,
            repository_ids: [job.repoId],
            permissions: write
                ? { contents: 'write', pull_requests: 'write' }
                : {
                      contents: 'read',
                      pull_requests: 'read',
                      administration: 'read',
                  },
        });
        return new Octokit({ log, auth: data.token });
    };
    const reader = await token(false);
    let writer: Client | undefined;
    try {
        await processJob(
            job,
            reader,
            env.APPLY === 'true'
                ? async () => (writer ??= await token(true))
                : null,
            (message, level = 'INFO', number) => {
                const entry = {
                    message,
                    level,
                    event: job.event ?? 'unknown',
                    handler: number ? 'dependabot-pr-review' : handler(job),
                    url: githubUrl(job.owner, job.repo, number ?? job.number),
                };
                if (level === 'WARNING') console.warn(entry);
                else if (level === 'ERROR') console.error(entry);
                else console.info(entry);
            },
        );
    } finally {
        try {
            if (writer) await writer.rest.apps.revokeInstallationAccessToken();
        } finally {
            await reader.rest.apps.revokeInstallationAccessToken();
        }
    }
}

export default {
    fetch: webhook,
    async scheduled(_controller: unknown, env: ScanEnv) {
        await env.REVIEWS.sendBatch([
            { body: { scan: 'installations', page: 1 } },
        ]);
    },
    async queue(batch: { messages: { body: ScanPage | Job }[] }, env: ScanEnv) {
        for (const message of batch.messages) {
            const job = message.body;
            try {
                if ('scan' in job) await consumePage(job, env);
                else await consume(job, env);
            } catch (err) {
                // Retry via Queues without logging GitHub payloads or credentials.
                const status =
                    err instanceof Error && 'status' in err
                        ? Number(err.status)
                        : 0;
                console.error({
                    message: 'queue job failed',
                    status,
                    ...('scan' in job
                        ? { event: 'scheduled.reconcile', ...job }
                        : {
                              event: job.event ?? 'unknown',
                              handler: handler(job),
                              url: githubUrl(job.owner, job.repo, job.number),
                          }),
                });
                throw new Error(
                    `Review failed (GitHub status ${status || 'unknown'})`,
                );
            }
        }
    },
};
