// node --test staging/pipedrive-export/preflight.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { preflight } from './preflight.mjs';

const GOOD_ENV = { GITHUB_REPOSITORY: 'mathieuthys/bmp-pipedrive-export', GITHUB_REPOSITORY_OWNER: 'mathieuthys', GITHUB_ACTOR: 'mathieuthys',
  GITHUB_REF: 'refs/heads/pipedrive-export', GITHUB_TOKEN: 'ghs_fake', EXPORT_BRANCH: 'pipedrive-export', EXPORT_ENVIRONMENT: 'pipedrive-staging' };
const GOOD_ENVIRONMENT = { name: 'pipedrive-staging', can_admins_bypass: false, protection_rules: [{ type: 'required_reviewers', prevent_self_review: false, reviewers: [{ type: 'User', reviewer: { login: 'mathieuthys' } }] }],
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } };
const GOOD_BRANCHES = { total_count: 1, branch_policies: [{ name: 'pipedrive-export', type: 'branch' }] };

const gh = ({ environment = GOOD_ENVIRONMENT, branches = GOOD_BRANCHES, envStatus = 200 } = {}) => {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url: String(url), auth: init.headers.Authorization });
    const json = (status, body) => new Response(JSON.stringify(body), { status });
    if (String(url).endsWith('/deployment-branch-policies')) return json(200, branches);
    if (String(url).includes('/environments/')) return envStatus === 200 ? json(200, environment) : json(envStatus, { message: 'no' });
    return json(404, {});
  };
  return { fetch, seen };
};

test('passes only when repo, branch, owner, reviewer and branch rule are all right', async () => {
  const w = gh();
  const r = await preflight(GOOD_ENV, { fetch: w.fetch });
  assert.equal(r.ok, true); assert.deepEqual(r.errors, []);
  assert.match(r.notes.join(' '), /"reviewers":\["mathieuthys"\]/, 'prints the environment exactly as GitHub returned it');
  assert.match(r.notes.join(' '), /"can_admins_bypass":false/); assert.match(r.notes.join(' '), /\["branch:pipedrive-export"\]/);
  assert.ok(w.seen.every(s => s.url.startsWith('https://api.github.com/repos/mathieuthys/bmp-pipedrive-export/')));
});

test('refuses the website repository, another branch and another person', async () => {
  for (const [patch, msg] of [[{ GITHUB_REPOSITORY: 'mathieuthys/buymarbellaproperty' }, /website repository/],
    [{ GITHUB_REF: 'refs/heads/main' }, /only refs\/heads\/pipedrive-export/], [{ GITHUB_ACTOR: 'lovable-dev[bot]' }, /repository owner/]]) {
    const r = await preflight({ ...GOOD_ENV, ...patch }, { fetch: gh().fetch });
    assert.equal(r.ok, false); assert.match(r.errors.join(' '), msg);
  }
});

test('refuses without a required reviewer or with an open branch rule, and fails closed on API errors', async () => {
  const cases = [
    [{ environment: { ...GOOD_ENVIRONMENT, protection_rules: [] } }, /no required reviewer/],
    [{ environment: { ...GOOD_ENVIRONMENT, protection_rules: [{ type: 'required_reviewers', reviewers: [] }] } }, /no required reviewer/],
    [{ environment: { ...GOOD_ENVIRONMENT, deployment_branch_policy: null } }, /limited to selected branches/],
    [{ environment: { ...GOOD_ENVIRONMENT, deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } } }, /limited to selected branches/],
    [{ branches: { branch_policies: [{ name: 'pipedrive-export', type: 'branch' }, { name: 'main', type: 'branch' }] } }, /exactly one branch/],
    [{ branches: { branch_policies: [{ name: '*', type: 'branch' }] } }, /exactly one branch/],
    [{ environment: { ...GOOD_ENVIRONMENT, can_admins_bypass: true } }, /bypass/],
    [{ environment: { ...GOOD_ENVIRONMENT, can_admins_bypass: undefined } }, /bypass/],
    [{ envStatus: 404 }, /could not be read \(HTTP 404\)/],
    [{ envStatus: 403 }, /could not be read \(HTTP 403\)/],
  ];
  for (const [opts, msg] of cases) {
    const r = await preflight(GOOD_ENV, { fetch: gh(opts).fetch });
    assert.equal(r.ok, false, String(msg)); assert.match(r.errors.join(' '), msg);
  }
  assert.equal((await preflight({ ...GOOD_ENV, GITHUB_TOKEN: '' }, { fetch: gh().fetch })).ok, false);
});

test('notes when self-review is blocked (a single owner could then never approve)', async () => {
  const env = { ...GOOD_ENVIRONMENT, protection_rules: [{ type: 'required_reviewers', prevent_self_review: true, reviewers: [{ type: 'User' }] }] };
  const r = await preflight(GOOD_ENV, { fetch: gh({ environment: env }).fetch });
  assert.equal(r.ok, true); assert.ok(r.notes.some(n => /cannot approve/.test(n)));
});
