import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const issuesUrl = 'https://api.github.com/repos/alexander199323-dot/dayz_server/issues?state=open&labels=sgc-ready&per_page=50';
const taskPattern = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/;

export async function readApprovedAssignments({ approvedIssues, trustedAuthors, completedTasks = [], retainedIssue, token, fetcher = fetch, signal = AbortSignal.timeout(8000) }) {
  const authors = new Map(trustedAuthors.map(({ id, login }) => [id, login]));
  if (!token || !authors.size || [...authors].some(([id, login]) =>
    !Number.isSafeInteger(id) || id <= 0 || typeof login !== 'string' || !/^[A-Za-z0-9-]+$/.test(login))) {
    throw new Error('An authenticated GitHub session and configured supervisor identities are required.');
  }
  const approvals = new Map();
  for (const { number, taskId, priority = 0 } of approvedIssues) {
    if (!Number.isSafeInteger(number) || number <= 0 || !taskPattern.test(taskId) || !Number.isSafeInteger(priority)
      || approvals.has(number)) {
      throw new Error('Each local approval requires a unique issue number, valid task ID and integer priority.');
    }
    approvals.set(number, { taskId, priority });
  }
  if (retainedIssue !== undefined && (!Number.isSafeInteger(retainedIssue) || retainedIssue <= 0)) {
    throw new Error('Retained issue must be a positive issue number.');
  }
  if (!approvals.size) return { status: 'no_approvals', assignments: [] };
  if (retainedIssue !== undefined && !approvals.has(retainedIssue)) return { status: 'ok', assignments: [] };

  let response;
  try {
    const url = retainedIssue === undefined ? issuesUrl : issuesUrl.split('?')[0] + '/' + retainedIssue;
    response = await fetcher(url, {
      headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2022-11-28' },
      redirect: 'error',
      signal,
    });
  } catch {
    return { status: 'offline', assignments: [] };
  }
  if (!response.ok) {
    const exhausted = response.headers.get('x-ratelimit-remaining') === '0';
    const retryValue = response.headers.get('retry-after');
    const retrySeconds = retryValue && /^\d+$/.test(retryValue) ? Number(retryValue) : NaN;
    let secondary = false;
    if (response.status === 403 && !exhausted && !Number.isSafeInteger(retrySeconds)) {
      try {
        const error = await response.json();
        secondary = typeof error?.message === 'string' && /secondary rate limit/i.test(error.message);
      } catch {
        // A permission or malformed response provides no secondary-limit evidence.
      }
    }
    const throttled = response.status === 429 || (response.status === 403 &&
      (exhausted || Number.isSafeInteger(retrySeconds) || secondary));
    if (!throttled) {
      const transient = [500, 502, 503, 504].includes(response.status) && Number.isSafeInteger(retrySeconds);
      return {
        status: 'http_' + response.status, assignments: [],
        ...(transient && { retryAfterSeconds: retrySeconds }),
      };
    }

    const resetValue = response.headers.get('x-ratelimit-reset');
    const resetAt = exhausted && resetValue && /^\d+$/.test(resetValue) ? Number(resetValue) : NaN;
    const resetDelay = Number.isSafeInteger(resetAt) ? Math.ceil(resetAt - Date.now() / 1000) : 0;
    return {
      status: 'throttled',
      assignments: [],
      retryAfterSeconds: Math.max(60, Number.isSafeInteger(retrySeconds) ? retrySeconds : 0, resetDelay),
    };
  }
  let issues;
  try { issues = await response.json(); } catch { return { status: 'invalid_response', assignments: [] }; }
  let listed;
  if (retainedIssue !== undefined) {
    if (issues?.number !== retainedIssue) return { status: 'invalid_response', assignments: [] };
    issues = [issues];
  } else if (!Array.isArray(issues) || issues.length > 50) {
    return { status: 'invalid_response', assignments: [] };
  } else {
    listed = new Set(issues.map(issue => issue?.number));
    if (listed.size !== issues.length || [...listed].some(number => !Number.isSafeInteger(number) || number <= 0)) {
      return { status: 'invalid_response', assignments: [] };
    }
  }

  const completed = new Set(completedTasks);
  const assignments = [];
  for (const issue of issues) {
    const approval = approvals.get(issue?.number);
    if (!approval || completed.has(approval.taskId) || issue.pull_request || issue.state !== 'open') continue;
    const author = authors.get(issue.user?.id);
    if (!author || issue.user.login !== author || !['OWNER', 'MEMBER', 'COLLABORATOR'].includes(issue.author_association)
      || !Array.isArray(issue.labels) || !issue.labels.some(label => label?.name === 'sgc-ready')) continue;
    if (typeof issue.title !== 'string' || !issue.title.startsWith('[' + approval.taskId + ']')) continue;
    assignments.push({ number: issue.number, taskId: approval.taskId, priority: approval.priority });
  }
  if (retainedIssue === undefined && issues.length === 50) {
    // A full first page can hide an older locally approved issue. Resolve only
    // missing approvals, using the existing authenticated exact-issue checks.
    for (const [number, approval] of approvals) {
      if (listed.has(number) || completed.has(approval.taskId)) continue;
      const result = await readApprovedAssignments({
        approvedIssues: [{ number, ...approval }], trustedAuthors, completedTasks,
        retainedIssue: number, token, fetcher, signal,
      });
      if (result.status === 'http_404' || result.status === 'http_410') continue;
      if (result.status !== 'ok') return result;
      assignments.push(...result.assignments);
    }
  }
  assignments.sort((a, b) => b.priority - a.priority || a.number - b.number);
  return { status: 'ok', assignments: assignments.filter(({ taskId }) => {
    if (completed.has(taskId)) return false;
    completed.add(taskId);
    return true;
  }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
    const result = await readApprovedAssignments({
      approvedIssues: config.approvedIssues,
      trustedAuthors: config.trustedAuthors,
      completedTasks: config.completedTasks,
      retainedIssue: process.argv[3] === undefined ? undefined : Number(process.argv[3]),
      token: process.env.SGC_GITHUB_TOKEN,
    });
    console.log(JSON.stringify(result));
  } catch {
    console.error('Could not read the approved GitHub queue. Check the local approval file and GitHub authentication.');
    process.exitCode = 1;
  }
}
