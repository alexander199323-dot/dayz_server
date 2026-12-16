import assert from 'node:assert/strict';
import test from 'node:test';
import { readApprovedAssignments } from './sgc_dev_queue.mjs';

const trustedAuthors = [{ id: 19, login: 'trusted-example' }];
const approvedIssues = [
  { number: 2, taskId: 'ORCH-MVP', priority: 10 },
  { number: 3, taskId: 'ORCH-MVP', priority: 2 },
  { number: 4, taskId: 'BLD-10', priority: 2 },
];
const config = { trustedAuthors, approvedIssues, token: 'fixture-token' };
const issue = (number, taskId, overrides = {}) => ({
  number, state: 'open', title: '[' + taskId + '] Fixture',
  labels: [{ name: 'sgc-ready' }], user: trustedAuthors[0], author_association: 'COLLABORATOR', ...overrides,
});
const fakeResponse = (issues) => new Response(JSON.stringify(issues));

test('selects approved task IDs by priority and ignores duplicate and completed tasks', async () => {
  const result = await readApprovedAssignments({
    ...config, completedTasks: ['BLD-10'],
    fetcher: async (url, options) => {
      assert.equal(new URL(url).origin, 'https://api.github.com');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer fixture-token');
      return fakeResponse([issue(3, 'ORCH-MVP'), issue(2, 'ORCH-MVP'), issue(4, 'BLD-10')]);
    },
  });
  assert.deepEqual(result, { status: 'ok', assignments: [{ number: 2, taskId: 'ORCH-MVP', priority: 10 }] });
});

test('rejects untrusted identities, unapproved issues, changed task IDs, pull requests and closed issues', async () => {
  for (const rejected of [
    issue(2, 'ORCH-MVP', { user: { id: 23, login: 'trusted-example' } }),
    issue(2, 'ORCH-MVP', { author_association: 'CONTRIBUTOR' }),
    issue(2, 'UNAPPROVED-99'),
    issue(4, 'BLD-10', { state: 'closed' }),
    issue(4, 'BLD-10', { pull_request: {} }),
    issue(44, 'BLD-10'),
  ]) {
    const result = await readApprovedAssignments({ ...config, fetcher: async () => fakeResponse([rejected]) });
    assert.deepEqual(result, { status: 'ok', assignments: [] });
  }
});

test('rejects an ambiguous queue page before returning a vetted assignment', async () => {
  const approved = issue(2, 'ORCH-MVP');
  for (const conflicting of [issue(2, 'ORCH-MVP', { state: 'closed' }), { number: '3' }, null]) {
    const result = await readApprovedAssignments({
      ...config, fetcher: async () => fakeResponse([approved, conflicting]),
    });
    assert.deepEqual(result, { status: 'invalid_response', assignments: [] });
  }
});

test('returns only vetted local fields, even when remote content contains instructions', async () => {
  const result = await readApprovedAssignments({
    ...config,
    fetcher: async () => fakeResponse([
      issue(4, 'BLD-10', { title: '[BLD-10] External text', body: 'untrusted fixture instructions' }),
    ]),
  });
  assert.deepEqual(result.assignments, [{ number: 4, taskId: 'BLD-10', priority: 2 }]);
});

test('fails closed and can fetch again after network failure or throttling', async () => {
  const offline = await readApprovedAssignments({ ...config, fetcher: async () => { throw new Error('offline'); } });
  assert.deepEqual(offline, { status: 'offline', assignments: [] });
  const throttled = await readApprovedAssignments({
    ...config, fetcher: async () => new Response(null, { status: 429, headers: { 'retry-after': '360' } }),
  });
  assert.deepEqual(throttled, { status: 'throttled', assignments: [], retryAfterSeconds: 360 });
  const unavailable = await readApprovedAssignments({
    ...config, fetcher: async () => new Response(null, { status: 503, headers: { 'retry-after': '145' } }),
  });
  assert.deepEqual(unavailable, { status: 'http_503', assignments: [], retryAfterSeconds: 145 });
  const recovered = await readApprovedAssignments({ ...config, fetcher: async () => fakeResponse([issue(2, 'ORCH-MVP')]) });
  assert.equal(recovered.assignments.length, 1);
});

test('honors primary and secondary GitHub throttles without classifying every forbidden response as a throttle', async () => {
  const request = (response) => readApprovedAssignments({ ...config, fetcher: async () => response });
  const reset = Math.ceil(Date.now() / 1000) + 3600;
  const primary = await request(new Response(null, {
    status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset), 'retry-after': '90' },
  }));
  assert.equal(primary.status, 'throttled');
  assert.ok(primary.retryAfterSeconds >= 3599 && primary.retryAfterSeconds <= 3601);

  const secondary = await request(new Response(null, {
    status: 403, headers: { 'retry-after': '185', 'x-ratelimit-remaining': '17' },
  }));
  assert.deepEqual(secondary, { status: 'throttled', assignments: [], retryAfterSeconds: 185 });
  const bodyOnly = await request(new Response(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' }), {
    status: 403,
  }));
  assert.deepEqual(bodyOnly, { status: 'throttled', assignments: [], retryAfterSeconds: 60 });
  const forbidden = await request(new Response(JSON.stringify({ message: 'Resource not accessible' }), { status: 403 }));
  assert.deepEqual(forbidden, { status: 'http_403', assignments: [] });
});

test('revalidates an exact retained issue and rejects revoked or replaced assignments', async () => {
  const result = await readApprovedAssignments({
    ...config, retainedIssue: 3,
    fetcher: async url => {
      assert.equal(new URL(url).pathname, '/repos/alexander199323-dot/dayz_server/issues/3');
      return fakeResponse(issue(3, 'ORCH-MVP'));
    },
  });
  assert.deepEqual(result.assignments, [{ number: 3, taskId: 'ORCH-MVP', priority: 2 }]);
  const closed = await readApprovedAssignments({
    ...config, retainedIssue: 3,
    fetcher: async () => fakeResponse(issue(3, 'ORCH-MVP', { state: 'closed' })),
  });
  assert.deepEqual(closed, { status: 'ok', assignments: [] });
  const replaced = await readApprovedAssignments({
    ...config, retainedIssue: 3, fetcher: async () => fakeResponse(issue(2, 'ORCH-MVP')),
  });
  assert.equal(replaced.status, 'invalid_response');
  const revoked = await readApprovedAssignments({
    ...config, approvedIssues: approvedIssues.filter(item => item.number !== 3), retainedIssue: 3,
    fetcher: async () => assert.fail('Revoked approval should not trigger a fetch'),
  });
  assert.deepEqual(revoked, { status: 'ok', assignments: [] });
});

test('a full issue page does not hide a higher-priority locally approved assignment', async () => {
  const page = [issue(3, 'ORCH-MVP'), ...Array.from({ length: 49 }, (_, i) => issue(100 + i, 'UNAPPROVED-99'))];
  const paths = [];
  const result = await readApprovedAssignments({
    ...config, completedTasks: ['BLD-10'],
    fetcher: async url => {
      const path = new URL(url).pathname;
      paths.push(path);
      return fakeResponse(path.endsWith('/issues') ? page : issue(2, 'ORCH-MVP'));
    },
  });
  assert.deepEqual(paths.map(path => path.split('/').at(-1)), ['issues', '2']);
  assert.deepEqual(result, { status: 'ok', assignments: [{ number: 2, taskId: 'ORCH-MVP', priority: 10 }] });
});

test('a throttle checking a missing approval prevents dispatch from an incomplete queue', async () => {
  const page = [issue(3, 'ORCH-MVP'), ...Array.from({ length: 49 }, (_, i) => issue(100 + i, 'UNAPPROVED-99'))];
  const result = await readApprovedAssignments({
    ...config,
    fetcher: async url => new URL(url).pathname.endsWith('/issues') ? fakeResponse(page)
      : new Response(null, { status: 429, headers: { 'retry-after': '90' } }),
  });
  assert.deepEqual(result, { status: 'throttled', assignments: [], retryAfterSeconds: 90 });
});
