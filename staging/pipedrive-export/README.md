# Pipedrive export to a separate staging project

A read-only copy of BMP's Pipedrive data in a **new, separate Supabase project** that exists only for this export.
Production BMP (Supabase project `wmhfpubkuypixomdjxbz`) is never touched, Pipedrive is only read, and nothing is
imported into the live CRM. Migration into the BMP CRM is a later, separately approved step.

## Where it runs, and why not in the website repository

The export runs from a **dedicated GitHub repository** (`mathieuthys/bmp-pipedrive-export`, branch `pipedrive-export`),
never from the website repository:

- **Manual start:** GitHub only offers "Run workflow" for workflows on a repository's default branch. Putting the
  export workflow on the website's `main` would tie it to the website release. In the dedicated repository the
  export branch *is* the default branch, so the workflow can be started by hand without touching the website.
- **Secret isolation:** any workflow in a repository can read that repository's secrets. Most commits to the website
  repository come from automated writers (Lovable), so export secrets must not live there.
- **Mandatory reviewer:** GitHub offers required reviewers on environments only in **public** repositories (all
  plans) or in private repositories on **GitHub Enterprise**. The website repository is private on a personal plan,
  where neither environment reviewers nor branch protection are available.

The website repository keeps the code and its tests (`.github/workflows/pipedrive-staging-export.yml`, tests only, no
secrets, no manual export). `dedicated-repo/build.sh` produces the dedicated repository's contents from this folder.

### Choose one

| | A. Public code-only repository (recommended) | B. Private repository on GitHub Enterprise |
|---|---|---|
| Required reviewer, environment secrets, branch rule | Yes, on the free plan | Yes |
| Cost | None | Enterprise Cloud (30-day trial, then paid); needs a GitHub organisation |
| What is public | The exporter code and tests (no data, no secrets), plus run status and times | Nothing |
| Data | Only in the private staging Supabase project | Same |

With A, runs print only the run id and status (`EXPORT_QUIET=1`). Counts and reconciliation are read in the staging
project. Secrets are never shown, forks never receive them, and only the owner can start a run.

## Gates before any secret is released

1. **Checks job** (no secrets): runs the exporter and preflight tests, then validates the request. The sample size
   must be 1 to 25, a full run needs `EXPORT EVERYTHING`, and reconcile needs a run id.
2. **Preflight** (`preflight.mjs`) fails closed. It refuses to continue unless all of these hold:
   - this is not the website repository;
   - the ref is `refs/heads/pipedrive-export`;
   - the run was started by the repository owner;
   - the `pipedrive-staging` environment has a required reviewer, and administrators cannot bypass it;
   - the environment allows exactly one branch, `pipedrive-export`.
   Any GitHub API error also stops the run.
3. **Reviewer approval** of the `pipedrive-staging` environment: Review deployments, then Approve.
4. **Export job**: the only job that receives the secrets, and it runs only from `pipedrive-export`.

## What is exported

| Data | How |
|---|---|
| Users, pipelines, stages, field definitions, labels, sources, activity types, filters, products | List endpoints |
| People, organisations | All, including inactive, with original ids |
| Leads | Active **and** archived |
| Deals | Open, won, lost and deleted. Archived deals come from the first route Pipedrive answers; if none answers, a problem is recorded |
| Activities, notes | All, including those linked to nothing |
| Files | Every file linked to a record, downloaded into the private bucket with its sha256 and all its links |
| Email | Customer conversations only (see below), with bodies, times and attachments |

Payloads are stored exactly as Pipedrive returned them, keyed by their original ids. Every failure becomes a row in
`pd_export.problems`: an unavailable endpoint, a download that still fails after six attempts, a size mismatch, a
Google Drive link, an unreadable email body, or a token that is not an admin's.

### Email scope

The default is `mail_scope = customer`. A thread is kept when Pipedrive links it to a deal, lead, person or
organisation, or when any of its participants is a linked contact or an exported person. For a kept thread, every
message is stored with its body, time and attachments, plus the reason it was kept (`scope_reason`).

These are **not stored at all**, only counted:
- the **drafts** folder, which is not read unless `include_drafts` is ticked;
- **unrelated correspondence** in inbox, sent and archive (newsletters, suppliers, private mail);
- **attachments of excluded emails**, which are never downloaded.

The counts appear in the reconciliation under `excluded_by_scope`.

Emails that colleagues linked to deals and people are customer conversations, so they are kept. Their bodies often
belong to the colleague's mailbox; whether each body could be read is recorded. `mail_scope = all` keeps every thread
and should be used only on explicit instruction.

**Other agents' mailboxes.** The Pipedrive mailbox API returns only the synced mailbox of the token's owner. There
are two ways to get another agent's full history:
- run the exporter once, mail only, with that agent's own token. This needs the agent's agreement and does not work
  for a deactivated Pipedrive user;
- have a Microsoft 365 admin export the mailbox with Purview eDiscovery or Content search. This needs the eDiscovery
  role and a licence that includes it.

## Security

- **Separate project:** an EU region, Mathieu as the only member, and MFA on.
- **Encryption:** data is encrypted at rest (AES-256) and travels over TLS.
- **Private schema:** the tables live in `pd_export` with RLS on every table and no policy. Nothing is granted to
  `anon`, `authenticated` or `PUBLIC`, and the setup undoes Supabase's default grants.
- **Functions:** all 9 RPC functions can be executed by `service_role` only.
- **Storage:** the bucket is private and has no storage policy.
- **Production guards:**
  - the exporter refuses the production project, any `buymarbellaproperty` host, and a legacy (JWT) service key
    that belongs to production or to another project;
  - `schema.sql`, `teardown.sql` and every run start refuse a database that holds the BMP website or CRM tables.

## Mathieu's manual setup

1. **Choose A or B** (see above).
2. **Create the Supabase staging project** at supabase.com > New project:
   - name it `bmp-pipedrive-staging` and pick an EU region (Frankfurt or Ireland);
   - choose a paid plan, since the free plan's 1 GB of storage may not hold 1,153 files;
   - keep the database password in your password manager;
   - make yourself the only organisation member and turn on MFA.
3. **Create the export tables.** In the SQL Editor, open a new query, paste all of
   `staging/pipedrive-export/schema.sql` and click Run. It must report Success.
4. **Create the dedicated repository** `mathieuthys/bmp-pipedrive-export`: public for A, or private inside an
   Enterprise organisation for B. Leave it empty and connect no apps (no Lovable, no Codex). Tell Claude when it
   exists: Claude pushes the contents to branch `pipedrive-export`, which becomes the default branch.
5. **Create the environment** in the dedicated repository: Settings > Environments > New environment, named
   `pipedrive-staging`. Then:
   - Required reviewers: `mathieuthys`;
   - Prevent self-review: **off**, so you can approve your own run;
   - Allow administrators to bypass configured protection rules: **off**;
   - Deployment branches and tags: Selected branches and tags, then add exactly `pipedrive-export`.
6. **Add the environment secrets** to that environment only, never in chat or in files:
   - `PIPEDRIVE_API_TOKEN`: in Pipedrive, signed in as yourself (admin), from Personal preferences > API;
   - `PIPEDRIVE_COMPANY_DOMAIN`: the part before `.pipedrive.com`;
   - `STAGING_SUPABASE_URL`: from the staging project's Settings > API, Project URL;
   - `STAGING_SERVICE_ROLE_KEY`: from the staging project's Settings > API Keys, use the staging project's
     **Secret key** (`sb_secret_...`) or its legacy `service_role` JWT. Never use a publishable/`anon` key or a
     production key. New `sb_secret_...` keys are sent on the `apikey` header only (not as `Authorization: Bearer`,
     because they are not JWTs); legacy `service_role` JWTs use both headers.

## Verify the setup (no secrets, no export)

Actions > **Pipedrive staging export** > Run workflow > branch `pipedrive-export`, mode `verify`. Only the checks job
runs: the tests, then the preflight, which prints the `pipedrive-staging` environment exactly as GitHub's API returns
it (reviewers, self-review, administrator bypass, allowed branches) and refuses if anything is wrong. The export job is
skipped, so no secret is released and nothing contacts Pipedrive or Supabase.

## Sample export procedure

1. Go to Actions > **Pipedrive staging export** > Run workflow. Set branch `pipedrive-export`, mode `sample`, sample
   size `5` and mail scope `customer`, and leave drafts off.
2. The checks job runs the tests, validates the request and runs the preflight. If the preflight refuses, it says
   which setting to fix.
3. When GitHub shows **Review deployments**, tick `pipedrive-staging` and click Approve.
4. The export job prints the run id and status. A sample takes a few minutes.
5. In the staging SQL Editor, run `select public.pd_export_reconcile('<run id>');` and
   `select entity, count(*) from pd_export.records group by 1;`. Then spot-check a few rows, one stored file in
   Storage and one email body.
6. Send Claude the reconcile output. It contains counts only, with no names or emails.
7. Start a full run only after the sample is confirmed: mode `full` with `confirm_full = EXPORT EVERYTHING`.
   Running it again fills gaps and never duplicates. GitHub stops a job after 6 hours; if that happens, run full again.

## Cleanup and retention (90 days)

A finished **full** export sets `retention_until` to 90 days after it finished; sample runs do not start the clock.
To see the deadline, run mode `retention`, or `select public.pd_export_retention();`. It shows `delete_by`,
`days_left` and `overdue`. Delete everything when the CRM migration is signed off or on `delete_by`, whichever
comes first.

Delete in this order:
1. Storage > `pipedrive-export` > select all > Delete, until the bucket is empty.
2. In the SQL Editor, run `staging/pipedrive-export/teardown.sql`. It runs as one transaction and refuses while files
   remain or if the database looks like production.
3. Delete the staging Supabase project: Project Settings > General > Delete project.
4. In Pipedrive, generate a new API token. This disables the old one.
5. In GitHub, delete the `pipedrive-staging` environment and its secrets, then archive or delete the dedicated
   repository.

Never download the export to a laptop or a shared drive.

## Tests

- `node --test staging/pipedrive-export/*.test.mjs` (exporter, preflight and workflow structure) uses a
  simulated Pipedrive, Supabase and GitHub, with no real data and no network. It covers:
  - GET-only requests, and the token never appearing in a URL or a log;
  - pagination, archived lists and retries;
  - files that are stored, that fail, or that are remote links;
  - the mail scope: drafts, unrelated mail and their attachments are never stored;
  - colleague emails, problems being recorded and sample limits;
  - the production and key guards, and every preflight refusal;
  - the workflow: secrets only in the export job, which needs the checks, the approval environment, a manual start
    from `pipedrive-export` and a mode other than `verify`.
- `bash staging/pipedrive-export/schema.test.sh` runs on a disposable Postgres with Supabase-like default grants.
  It covers:
  - the production guard at setup, at each run and at teardown;
  - no access for API roles, functions callable by the service role only, and no storage policy;
  - original ids, reconciliation, retention and teardown.
