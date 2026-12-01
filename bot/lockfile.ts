import type { Octokit } from '@octokit/rest';

type Client = InstanceType<typeof Octokit>;
type Expected = ReadonlyMap<string, string | undefined>;
function record(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function stableVersion(v: unknown) {
    if (
        typeof v !== 'string' ||
        !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v)
    )
        return;
    const parts = v.split('.').map(Number);
    if (parts.every(Number.isSafeInteger)) return parts;
}

// Only registry tarball updates in an otherwise unchanged npm v3 lockfile.
export function qualifies(before: unknown, after: unknown, expected: Expected) {
    if (!record(before) || !record(after) || before.lockfileVersion !== 3)
        return false;
    const { packages: old, ...oldHeader } = before;
    const { packages: next, ...header } = after;
    if (
        !record(old) ||
        !record(next) ||
        JSON.stringify(oldHeader) !== JSON.stringify(header) ||
        Object.keys(old).length !== Object.keys(next).length
    )
        return false;
    const seen = new Set<string>();
    for (const [path, entry] of Object.entries(next)) {
        if (!Object.hasOwn(old, path)) return false;
        const previous = old[path];
        if (JSON.stringify(previous) === JSON.stringify(entry)) continue;
        const name = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(
            path,
        )?.[1];
        if (!name || !expected.has(name) || !record(previous) || !record(entry))
            return false;
        const {
            version: a,
            resolved: from,
            integrity: oldHash,
            ...left
        } = previous;
        const { version: b, resolved: to, integrity: hash, ...right } = entry;
        const v = stableVersion(a),
            w = stableVersion(b);
        const prefix = `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-`;
        if (
            !v ||
            !w ||
            v[0] !== w[0] ||
            !(w[1] > v[1] || (w[1] === v[1] && w[2] > v[2])) ||
            (expected.get(name) !== undefined && expected.get(name) !== b) ||
            from !== `${prefix}${a}.tgz` ||
            to !== `${prefix}${b}.tgz` ||
            typeof oldHash !== 'string' ||
            typeof hash !== 'string' ||
            !/^sha512-[A-Za-z0-9+/]{86}==$/.test(hash) ||
            JSON.stringify(left) !== JSON.stringify(right)
        )
            return false;
        seen.add(name);
    }
    return seen.size > 0 && seen.size === expected.size;
}

export async function lockfileDecision(
    api: Client,
    target: { owner: string; repo: string },
    pr: { changed_files: number; base: { sha: string }; head: { sha: string } },
    expected: Expected,
) {
    const skip =
        'missing update-type: cannot verify a patch/minor-only package-lock.json change';
    if (pr.changed_files !== 1) return skip;
    const { data: diff } = await api.rest.repos.compareCommitsWithBasehead({
        ...target,
        basehead: `${pr.base.sha}...${pr.head.sha}`,
        per_page: 1,
    });
    const file = diff.files?.[0];
    if (
        diff.files?.length !== 1 ||
        file?.status !== 'modified' ||
        file.filename.split('/').at(-1) !== 'package-lock.json'
    )
        return skip;
    const read = async (ref: string) => {
        const { data } = await api.rest.repos.getContent({
            ...target,
            ref,
            path: file.filename,
        });
        if (
            !('content' in data) ||
            data.type !== 'file' ||
            data.encoding !== 'base64'
        )
            return;
        try {
            return JSON.parse(
                Buffer.from(data.content, 'base64').toString('utf8'),
            );
        } catch {
            return;
        }
    };
    // GitHub's PR diff is relative to the merge base, not today's base branch tip.
    const [before, after] = await Promise.all([
        read(diff.merge_base_commit.sha),
        read(pr.head.sha),
    ]);
    return qualifies(before, after, expected) ? null : skip;
}
