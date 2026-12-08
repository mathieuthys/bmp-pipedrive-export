// Structure of the dedicated export workflow: secrets reach only the export job, which needs the checks job,
// uses the approval environment and runs only on a manual start from the export branch.
// node --test staging/pipedrive-export/workflow.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const path = ['.github/workflows/export.yml', 'staging/pipedrive-export/dedicated-repo/.github/workflows/export.yml'].find(existsSync);
const text = readFileSync(path, 'utf8');
const [head, exportJob] = text.split(/\n  export:\n/);

test('workflow file found and split into jobs', () => { assert.ok(path); assert.ok(exportJob, 'export job present'); });

test('no secret is referenced outside the export job, and none is inherited', () => {
  assert.ok(!/\$\{\{\s*secrets\./.test(head), 'checks job and triggers use no secrets');
  assert.ok(!/secrets:\s*inherit/.test(text));
  assert.equal((exportJob.match(/\$\{\{\s*secrets\.[A-Z_]+\s*\}\}/g) ?? []).length, 4);
});

test('export job: after checks, manual start only, export branch only, approval environment, not for verify', () => {
  assert.match(exportJob, /needs: checks/);
  assert.match(exportJob, /if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/pipedrive-export' && inputs\.mode != 'verify'/);
  assert.match(exportJob, /environment: pipedrive-staging/);
  assert.match(exportJob, /EXPORT_QUIET: '1'/);
  assert.match(exportJob, /reconcile\) EXPORT_QUIET=0 node \$x --reconcile/, 'reconcile mode prints the aggregate JSON report');
});

test('preflight runs on every manual start before the export job; push runs tests only', () => {
  assert.match(head, /workflow_dispatch:/);
  assert.match(head, /- name: Preflight \(fails closed\)\n\s+if: github\.event_name == 'workflow_dispatch'/);
  assert.match(head, /options: \[verify, sample, full, reconcile, retention\]/);
  assert.match(head, /default: verify/);
  assert.match(head, /permissions:\n\s+contents: read\n\s+actions: read/);
});
