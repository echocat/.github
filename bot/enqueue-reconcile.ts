import { $ } from 'bun';
import type { ScanPage } from './reconcile';

const config = Bun.TOML.parse(await Bun.file('wrangler.toml').text()) as {
    account_id: string;
    queues: { producers: { binding: string; queue: string }[] };
};
const name = config.queues.producers.find(
    (p) => p.binding === 'REVIEWS',
)?.queue;
if (!name) throw new Error('Missing REVIEWS queue in wrangler.toml');

const auth = await $`wrangler auth token --json`.quiet().nothrow();
if (auth.exitCode !== 0 || !auth.text().trim())
    throw new Error('Cloudflare authentication failed. Run mise run cf:login.');
let authObj = undefined;
try {
    authObj = JSON.parse(auth.text().trim());
} catch {
    throw new Error('Cannot parse output wrangler auth token --json');
}
if (!authObj || typeof authObj.token !== 'string')
    throw new Error('Illegal output of wrangler auth token --json');
const headers = {
    Authorization: `Bearer ${authObj.token}`,
    'Content-Type': 'application/json',
};
const url = `https://api.cloudflare.com/client/v4/accounts/${config.account_id}/queues`;
const lookup = await fetch(`${url}?queue_name=${encodeURIComponent(name)}`, {
    headers,
});
if (!lookup.ok) throw new Error(`Queue lookup failed: HTTP ${lookup.status}`);
const { result } = (await lookup.json()) as {
    result: { queue_name: string; queue_id: string }[];
};
const queue = result.find((q) => q.queue_name === name);
if (!queue) throw new Error(`Queue ${name} not found`);

const body: ScanPage = { scan: 'installations', page: 1 };
const sent = await fetch(`${url}/${queue.queue_id}/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ content_type: 'json', body }),
});
if (!sent.ok) throw new Error(`Could not enqueue scan: HTTP ${sent.status}`);
console.info(
    `Reconciliation queued on ${name}. Follow progress with mise run tail.`,
);
