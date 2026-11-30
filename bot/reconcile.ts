import type { Octokit } from '@octokit/rest';
import { dependabotId } from './review';
import type { Job } from './worker';

export type ScanPage = (
    | { scan: 'installations' }
    | { scan: 'repositories'; installation: number }
    | {
          scan: 'pulls';
          installation: number;
          owner: string;
          repo: string;
          repoId: number;
      }
) & { page: number };

// One GitHub page per invocation keeps scans within Worker subrequest limits.
// Leave space for the next-page marker in the same Queue batch (max 100).
export async function scanPage(
    task: ScanPage,
    api: InstanceType<typeof Octokit>,
) {
    const jobs: (ScanPage | Job)[] = [];
    const paging = { page: task.page, per_page: 50 };
    let link: string | undefined;
    switch (task.scan) {
        case 'installations': {
            const result = await api.rest.apps.listInstallations(paging);
            link = result.headers.link;
            for (const installation of result.data) {
                if (!installation.suspended_at)
                    jobs.push({
                        scan: 'repositories',
                        installation: installation.id,
                        page: 1,
                    });
            }
            break;
        }
        case 'repositories': {
            const result =
                await api.rest.apps.listReposAccessibleToInstallation(paging);
            link = result.headers.link;
            for (const repo of result.data.repositories) {
                if (!repo.archived && !repo.disabled)
                    jobs.push({
                        scan: 'pulls',
                        installation: task.installation,
                        owner: repo.owner.login,
                        repo: repo.name,
                        repoId: repo.id,
                        page: 1,
                    });
            }
            break;
        }
        case 'pulls': {
            const { owner, repo, repoId, installation } = task;
            const result = await api.rest.pulls.list({
                owner,
                repo,
                state: 'open',
                ...paging,
            });
            link = result.headers.link;
            for (const pr of result.data) {
                if (
                    !pr.draft &&
                    pr.user?.id === dependabotId &&
                    pr.head.repo?.id === repoId
                )
                    jobs.push({
                        owner,
                        repo,
                        repoId,
                        installation,
                        event: 'scheduled.reconcile',
                        sha: pr.head.sha,
                        number: pr.number,
                    });
            }
            break;
        }
    }
    if (link?.includes('rel="next"'))
        jobs.push({ ...task, page: task.page + 1 });
    return jobs;
}
