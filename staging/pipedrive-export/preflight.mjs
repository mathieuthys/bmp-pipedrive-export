// Preflight for the export workflow. Runs BEFORE any secret is released and fails closed:
// the export job only starts when every check below passes.
//   1. It runs in the dedicated export repository, never in the BMP website repository.
//   2. It runs from the dedicated export branch only.
//   3. It was started by the repository owner.
//   4. The GitHub environment holding the secrets exists, has a required reviewer that administrators cannot bypass,
//      and may only be used from the
//      dedicated export branch (custom branch policy with exactly that one branch).
// Any API error (for example a plan that does not offer environments or reviewers) stops the run.
export const WEBSITE_REPOSITORY = 'mathieuthys/buymarbellaproperty';

export async function preflight(env, { fetch = globalThis.fetch } = {}) {
  const errors = [], notes = [];
  const repo = env.GITHUB_REPOSITORY, branch = env.EXPORT_BRANCH, envName = env.EXPORT_ENVIRONMENT;
  if (!repo || !branch || !envName || !env.GITHUB_TOKEN) return { ok: false, errors: ['preflight settings missing'], notes };
  if (repo.toLowerCase() === WEBSITE_REPOSITORY) errors.push('This workflow must not run in the website repository; use the dedicated export repository.');
  if (env.GITHUB_REF !== `refs/heads/${branch}`) errors.push(`Started from ${env.GITHUB_REF}; only refs/heads/${branch} may run the export.`);
  if (!env.GITHUB_ACTOR || env.GITHUB_ACTOR !== env.GITHUB_REPOSITORY_OWNER) errors.push('Only the repository owner may start the export.');

  const api = async path => {
    const r = await fetch(`https://api.github.com/repos/${repo}${path}`, { headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } });
    return { status: r.status, body: r.ok ? await r.json() : null };
  };
  const e = await api(`/environments/${encodeURIComponent(envName)}`);
  if (e.status !== 200) {
    errors.push(`Environment "${envName}" could not be read (HTTP ${e.status}). Create it with a required reviewer; on a private repository this needs GitHub Enterprise.`);
  } else {
    const rules = e.body.protection_rules ?? [];
    notes.push('environment as read from GitHub: ' + JSON.stringify({ reviewers: rules.filter(r => r.type === 'required_reviewers')
      .flatMap(r => (r.reviewers ?? []).map(x => x.reviewer?.login ?? x.reviewer?.slug ?? x.type)), prevent_self_review: rules.find(r => r.type === 'required_reviewers')?.prevent_self_review ?? null,
      can_admins_bypass: e.body.can_admins_bypass ?? null, deployment_branch_policy: e.body.deployment_branch_policy ?? null }));
    const reviewers = rules.filter(r => r.type === 'required_reviewers').flatMap(r => r.reviewers ?? []);
    if (!reviewers.length) errors.push(`Environment "${envName}" has no required reviewer. Add one (Settings > Environments). On a private repository GitHub offers this only with Enterprise.`);
    if (e.body.can_admins_bypass !== false) errors.push(`Environment "${envName}" lets administrators bypass the reviewer. Untick "Allow administrators to bypass configured protection rules".`);
    if (rules.some(r => r.type === 'required_reviewers' && r.prevent_self_review)) notes.push('Prevent self-review is on: the person who starts the run cannot approve it.');
    const policy = e.body.deployment_branch_policy;
    if (!policy || policy.protected_branches !== false || policy.custom_branch_policies !== true) {
      errors.push(`Environment "${envName}" must be limited to selected branches (Deployment branches and tags: Selected, only "${branch}").`);
    } else {
      const b = await api(`/environments/${encodeURIComponent(envName)}/deployment-branch-policies`);
      const names = (b.body?.branch_policies ?? []).map(p => `${p.type ?? 'branch'}:${p.name}`);
      if (b.status !== 200) errors.push(`Branch rules of "${envName}" could not be read (HTTP ${b.status}).`);
      else notes.push('allowed branches as read from GitHub: ' + JSON.stringify(names));
      if (b.status === 200 && (names.length !== 1 || names[0] !== `branch:${branch}`)) errors.push(`Environment "${envName}" must allow exactly one branch, "${branch}" (found: ${names.join(', ') || 'none'}).`);
    }
  }
  return { ok: errors.length === 0, errors, notes };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = await preflight(process.env);
  for (const n of result.notes) console.log('note: ' + n);
  for (const e of result.errors) console.log('refused: ' + e);
  console.log(result.ok ? 'preflight passed' : 'preflight failed: the export will not start');
  process.exit(result.ok ? 0 : 1);
}
