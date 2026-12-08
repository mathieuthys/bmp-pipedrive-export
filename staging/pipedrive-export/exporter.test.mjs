// Exporter tests against a simulated Pipedrive and a simulated staging Supabase. No network, no real data.
// Run: node --test staging/pipedrive-export/exporter.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExporter, checkConfig, makeRedactor, sha256 } from './exporter.mjs';

const TOKEN = 'pd-token-THIS-MUST-NEVER-APPEAR-1234567890', KEY = 'sb_secret_test-THIS-MUST-NEVER-APPEAR-0987654321';
const ENV = { PIPEDRIVE_API_TOKEN: TOKEN, PIPEDRIVE_COMPANY_DOMAIN: 'fictionalco', STAGING_SUPABASE_URL: 'https://nvvncgshfjjlphfxjvxq.supabase.co', STAGING_SERVICE_ROLE_KEY: KEY };

function fakeWorld({ archivedDealsRoute = '/api/v2/deals/archived', failFileId = 3, rateLimitOnce = true, admin = true, expectedApiKey = KEY } = {}) {
  const calls = [], rpc = [], uploads = [];
  let limited = !rateLimitOnce;
  const persons = Array.from({ length: 7 }, (_, i) => ({ id: 100 + i, name: 'Fict ' + i, emails: [{ value: i === 6 ? 'f0@example.invalid' : `f${i}@example.invalid` }] }));
  const leadsActive = [{ id: 'l-1', person_id: 100 }, { id: 'l-2', person_id: 101 }];
  const leadsArchived = [{ id: 'l-9', person_id: 102, is_archived: true, archive_time: '2026-01-01' }];
  const files = [
    { id: 1, name: 'brochure.pdf', file_size: 5, deal_id: 50, remote_location: 's3', active_flag: true },
    { id: 2, name: 'photo.jpg', file_size: 4, person_id: 100, mail_message_id: 900, remote_location: 's3', active_flag: true },
    { id: 3, name: 'broken.pdf', file_size: 9, person_id: 101, remote_location: 's3', active_flag: true },
    { id: 4, name: 'gdoc', remote_location: 'googledrive', active_flag: true },
    { id: 5, name: 'private-invoice.pdf', file_size: 3, mail_message_id: 903, remote_location: 's3', active_flag: true },
    { id: 6, name: 'draft-attachment.pdf', file_size: 3, mail_message_id: 904, remote_location: 's3', active_flag: true },
  ];
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input)), method = (init.method ?? 'GET').toUpperCase();
    if (url.hostname === 'nvvncgshfjjlphfxjvxq.supabase.co') {
      if (url.pathname.startsWith('/rest/v1/rpc/')) {
        const fn = url.pathname.split('/').pop(), args = JSON.parse(init.body);
        rpc.push({ fn, args, headers: { apiKeyMatches: init.headers.apikey === expectedApiKey, hasAuthorization: Boolean(init.headers.Authorization), bearerMatches: init.headers.Authorization === 'Bearer ' + (init.headers.apikey ?? '') } });
        if (fn === 'pd_export_start_run') return json(200, 'run-1');
        if (fn === 'pd_export_reconcile') return json(200, { ok: true });
        return json(200, 1);
      }
      if (url.pathname.startsWith('/storage/v1/object/pipedrive-export/')) { uploads.push({ path: decodeURIComponent(url.pathname.slice(36)), size: init.body.length, headers: { apiKeyMatches: init.headers.apikey === KEY || init.headers.apikey === ENV.STAGING_SERVICE_ROLE_KEY, hasAuthorization: Boolean(init.headers.Authorization) } }); return json(200, {}); }
      return json(404, {});
    }
    calls.push({ method, path: url.pathname, query: url.search, headers: init.headers });
    if (method !== 'GET') return json(405, {});
    if (!limited) { limited = true; return new Response('slow down', { status: 429, headers: { 'retry-after': '0' } }); }
    const q = Object.fromEntries(url.searchParams), p = url.pathname;
    const cursorPage = (all, size = 4) => { const at = Number(q.cursor ?? 0), page = all.slice(at, at + size);
      return json(200, { data: page, additional_data: { next_cursor: at + size < all.length ? String(at + size) : null } }); };
    const offsetPage = (all) => { const s = Number(q.start ?? 0), l = Math.min(Number(q.limit ?? 100), 2), page = all.slice(s, s + l);
      return json(200, { data: page, additional_data: { pagination: { more_items_in_collection: s + l < all.length, next_start: s + l } } }); };
    if (p === '/v1/users/me') return json(200, { data: { id: 77, is_admin: admin } });
    if (p === '/api/v2/persons') return cursorPage(persons);
    if (p === '/api/v2/organizations') return cursorPage([{ id: 5, name: 'Fict Org' }]);
    if (p === '/v1/leads') return offsetPage(leadsActive);
    if (p === '/v1/leads/archived') return offsetPage(leadsArchived);
    if (p === '/api/v2/deals' && !q.is_archived) return cursorPage(q.status === 'open' ? [{ id: 50, person_id: 100 }] : q.status === 'won' ? [{ id: 51, person_id: 101 }] : []);
    if (p === archivedDealsRoute) return cursorPage([{ id: 60, person_id: 103, is_archived: true }]);
    if (p === '/api/v2/activities') return cursorPage([{ id: 70, person_id: 100, deal_id: 50 }, { id: 71 }, { id: 72, lead_id: 'l-404' }]);
    if (p === '/v1/notes') return offsetPage([{ id: 80, person_id: 100 }, { id: 81, lead_id: 'l-9' }]);
    if (p === '/v1/files') return offsetPage(files);
    const dl = p.match(/^\/v1\/files\/(\d+)\/download$/);
    if (dl) return Number(dl[1]) === failFileId ? json(500, { error: 'boom' }) : new Response(Buffer.from(dl[1] === '1' ? 'hello' : 'jpg'), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    if (p === '/v1/mailbox/mailThreads') return json(200, { data: q.folder === 'inbox' ? [{ id: 300, deal_id: 50 }]
      : q.folder === 'sent' ? [{ id: 300, deal_id: 50 }, { id: 301, parties: { to: [{ email_address: 'F1@example.invalid' }] } }]
      : q.folder === 'archive' ? [{ id: 302, parties: { from: [{ email_address: 'news@shop.invalid' }] } }]
      : q.folder === 'drafts' ? [{ id: 303 }] : [],
      additional_data: { pagination: { more_items_in_collection: false } } });
    const tm = p.match(/^\/v1\/mailbox\/mailThreads\/(\d+)\/mailMessages$/);
    if (tm) return json(200, { data: tm[1] === '300' ? [{ id: 900, has_attachments_flag: 1, message_time: '2026-11-01T10:00:00Z' }, { id: 901 }]
      : tm[1] === '301' ? [{ id: 902 }] : tm[1] === '302' ? [{ id: 903, has_attachments_flag: 1 }] : [{ id: 904, has_attachments_flag: 1 }] });
    const mm = p.match(/^\/v1\/mailbox\/mailMessages\/(\d+)$/);
    const lm = p.match(/^\/v1\/(deals|persons)\/(\d+)\/mailMessages$/);
    if (lm) return json(200, { data: lm[1] === 'deals' && lm[2] === '50' ? [{ object: 'mailMessage', data: { id: 900, user_id: 77 } }, { object: 'mailMessage', data: { id: 950, user_id: 12, mail_thread_id: 400, has_attachments_flag: 0 } }] : [],
      additional_data: { pagination: { more_items_in_collection: false } } });
    if (mm) return mm[1] === '950' ? json(403, { error: 'other mailbox' }) : mm[1] === '902' ? json(403, { error: 'not yours' }) : json(200, { data: { id: Number(mm[1]), body: mm[1] === '901' ? '' : '<p>Fictional body</p>' } });
    return json(404, { error: 'unknown endpoint' });
  };
  return { fetch, calls, rpc, uploads };
}

const quiet = () => {};
const run = async (world, opts, env = ENV) => {
  const lines = [];
  const ex = createExporter(env, { fetch: world.fetch, log: l => lines.push(l), sleep: async () => {} });
  const result = await ex.run(opts);
  return { result, lines };
};

test('configuration: secrets required, production project refused, http refused', () => {
  assert.throws(() => checkConfig({}), /Missing settings/);
  assert.throws(() => checkConfig({ ...ENV, STAGING_SUPABASE_URL: 'https://wmhfpubkuypixomdjxbz.supabase.co' }), /production BMP project/);
  assert.throws(() => checkConfig({ ...ENV, STAGING_SUPABASE_URL: 'http://nvvncgshfjjlphfxjvxq.supabase.co' }), /https/);
  assert.throws(() => checkConfig({ ...ENV, PIPEDRIVE_COMPANY_DOMAIN: 'evil.com/x' }), /bare company name/);
  assert.throws(() => checkConfig({ ...ENV, STAGING_SUPABASE_URL: 'https://db.buymarbellaproperty.com' }), /production BMP project/);
  const jwt = claims => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');
  assert.throws(() => checkConfig({ ...ENV, STAGING_SERVICE_ROLE_KEY: jwt({ role: 'service_role', ref: 'wmhfpubkuypixomdjxbz' }) }), /production BMP project/);
  assert.throws(() => checkConfig({ ...ENV, STAGING_SERVICE_ROLE_KEY: jwt({ role: 'service_role', ref: 'otherref' }) }), /different project/);
  assert.throws(() => checkConfig({ ...ENV, STAGING_SERVICE_ROLE_KEY: jwt({ role: 'service_role' }) }), /different project/);
  assert.throws(() => checkConfig({ ...ENV, STAGING_SERVICE_ROLE_KEY: jwt({ role: 'anon', ref: 'nvvncgshfjjlphfxjvxq' }) }), /not a service_role/);
  assert.doesNotThrow(() => checkConfig({ ...ENV, STAGING_SERVICE_ROLE_KEY: jwt({ role: 'service_role', ref: 'nvvncgshfjjlphfxjvxq' }) }));
  assert.doesNotThrow(() => checkConfig({ ...ENV, STAGING_SERVICE_ROLE_KEY: 'sb_secret_abcdefghijklmnop' }));
  assert.throws(() => checkConfig({ ...ENV, STAGING_SERVICE_ROLE_KEY: 'sb_publishable_not-a-secret' }), /must be an sb_secret_/);
  assert.throws(() => checkConfig({ ...ENV, STAGING_SERVICE_ROLE_KEY: 'not-a-supabase-key' }), /must be an sb_secret_/);
  assert.throws(() => checkConfig({ ...ENV, STAGING_SERVICE_ROLE_KEY: 'a.b.c' }), /not a valid service_role JWT/);
  assert.equal(makeRedactor([TOKEN])(`error with ${TOKEN} inside`), 'error with [redacted] inside');
});

test('staging-only: exactly nvvncgshfjjlphfxjvxq is accepted, production and every other project are refused', () => {
  const ok = u => assert.doesNotThrow(() => checkConfig({ ...ENV, STAGING_SUPABASE_URL: u }), u);
  const no = (u, re) => assert.throws(() => checkConfig({ ...ENV, STAGING_SUPABASE_URL: u }), re, u);
  ok('https://nvvncgshfjjlphfxjvxq.supabase.co');
  ok('https://nvvncgshfjjlphfxjvxq.supabase.co/');
  ok('https://NVVNCGSHFJJLPHFXJVXQ.supabase.co');
  // production
  no('https://wmhfpubkuypixomdjxbz.supabase.co', /production BMP project/);
  no('https://nvvncgshfjjlphfxjvxq.wmhfpubkuypixomdjxbz.supabase.co', /production BMP project/);
  no('https://api.buymarbellaproperty.com', /production BMP project/);
  // every other project or host
  for (const u of [
    'https://abcdefghijklmnopqrst.supabase.co',
    'https://nvvncgshfjjlphfxjvxa.supabase.co',
    'https://nvvncgshfjjlphfxjvxq.supabase.co.evil.example',
    'https://nvvncgshfjjlphfxjvxq.supabase.in',
    'https://evil.nvvncgshfjjlphfxjvxq.supabase.co',
    'https://xnvvncgshfjjlphfxjvxq.supabase.co',
    'https://nvvncgshfjjlphfxjvxq.supabase.co:8443',
    'https://user:pw@nvvncgshfjjlphfxjvxq.supabase.co',
    'https://nvvncgshfjjlphfxjvxq.supabase.co/rest/v1',
    'https://nvvncgshfjjlphfxjvxq.supabase.co/?x=1',
    'https://localhost', 'https://127.0.0.1',
  ]) no(u, /staging project only/);
  no('http://nvvncgshfjjlphfxjvxq.supabase.co', /https/);
  no('http://localhost:54321', /Refusing/);
  no('not a url', /not a valid URL/);
  // the service key must be for the staging project
  const jwt = claims => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');
  assert.throws(() => checkConfig({ ...ENV, STAGING_SERVICE_ROLE_KEY: jwt({ role: 'service_role', ref: 'abcdefghijklmnopqrst' }) }), /different project/);
  assert.doesNotThrow(() => checkConfig({ ...ENV, STAGING_SERVICE_ROLE_KEY: jwt({ role: 'service_role', ref: 'nvvncgshfjjlphfxjvxq' }) }));
});

test('staging-only: a refused URL stops the exporter before any network call', async () => {
  let calls = 0;
  const fetch = async () => { calls++; throw new Error('must not be called'); };
  for (const u of ['https://wmhfpubkuypixomdjxbz.supabase.co', 'https://abcdefghijklmnopqrst.supabase.co'])
    assert.throws(() => createExporter({ ...ENV, STAGING_SUPABASE_URL: u }, { fetch, log: () => {}, sleep: async () => {} }), /Refusing/);
  assert.equal(calls, 0);
});


test('legacy service_role JWT remains supported with apikey and Bearer headers', async () => {
  const legacy = ['e30', Buffer.from(JSON.stringify({ role: 'service_role', ref: 'nvvncgshfjjlphfxjvxq' })).toString('base64url'), 'sig'].join('.');
  const w = fakeWorld({ failFileId: 999, rateLimitOnce: false, expectedApiKey: legacy });
  await run(w, { mode: 'sample', sample: 1, only: ['persons'] }, { ...ENV, STAGING_SERVICE_ROLE_KEY: legacy });
  assert.ok(w.rpc.length > 0);
  assert.deepEqual(w.rpc.map(x => x.headers), w.rpc.map(() => ({ apiKeyMatches: true, hasAuthorization: true, bearerMatches: true })));
});

test('full run: read-only, everything stored with original ids, archived included, gaps recorded, no secret leaks', async () => {
  const w = fakeWorld();
  const { result, lines } = await run(w, { mode: 'full' });
  // Pipedrive was only read, and the token never travelled in a URL.
  assert.ok(w.calls.length > 20);
  assert.ok(w.calls.every(c => c.method === 'GET'));
  assert.ok(w.calls.every(c => !c.query.includes(TOKEN) && !c.path.includes(TOKEN)));
  assert.ok(w.calls.every(c => c.headers['x-api-token'] === TOKEN));
  // Nothing printed or stored contains a secret.
  const everything = JSON.stringify({ lines, rpc: w.rpc, result });
  assert.ok(!everything.includes(TOKEN) && !everything.includes(KEY));
  const recs = w.rpc.filter(c => c.fn === 'pd_export_upsert_records').flatMap(c => c.args.p_rows);
  const byEntity = e => recs.filter(r => r.entity === e);
  assert.equal(byEntity('persons').length, 7, 'all persons across pages (cursor pagination)');
  assert.deepEqual(byEntity('leads').map(r => r.id).sort(), ['l-1', 'l-2', 'l-9']);
  assert.equal(byEntity('leads').length, 3, 'active and archived leads are fetched from separate API endpoints without overlap');
  assert.ok(w.calls.some(x => x.path === '/v1/leads' && !new URLSearchParams(x.query).has('archived_status')),
    'active leads endpoint is called without the deprecated archived_status parameter');
  assert.ok(w.calls.some(x => x.path === '/v1/leads/archived'),
    'archived leads are fetched through the dedicated archived endpoint');
  assert.equal(byEntity('leads').find(r => r.id === 'l-9').archived, true);
  assert.deepEqual(byEntity('deals').map(r => r.id).sort(), ['50', '51', '60']);
  assert.equal(byEntity('deals').find(r => r.id === '60').archived, true);
  assert.equal(byEntity('activities').length, 3); assert.equal(byEntity('notes').length, 2);
  assert.ok(recs.every(r => r.sha256 === sha256(JSON.stringify(r.payload))), 'payload hash recorded');
  // Files: contents stored with hash; failure, remote link recorded, not skipped silently.
  const files = w.rpc.filter(c => c.fn === 'pd_export_upsert_file').map(c => c.args.p);
  assert.deepEqual(files.map(f => [f.id, f.status]).sort(), [[1, 'stored'], [2, 'stored'], [3, 'failed'], [4, 'skipped_remote_link']],
    'attachments of out-of-scope mail (5) and of drafts (6) are not stored');
  assert.equal(files.find(f => f.id === 1).sha256, sha256(Buffer.from('hello')));
  assert.equal(files.find(f => f.id === 1).deal_id, 50, 'relationship kept');
  assert.deepEqual(w.uploads.map(u => u.path).sort(), ['files/1/brochure.pdf', 'files/2/photo.jpg']);
  assert.ok(!w.calls.some(c => c.path === '/v1/files/5/download' || c.path === '/v1/files/6/download'));
  const problems = w.rpc.filter(c => c.fn === 'pd_export_problem').map(c => c.args.p);
  assert.ok(problems.some(p => p.kind === 'download_failed' && p.id === '3'));
  assert.ok(problems.some(p => p.kind === 'size_mismatch' && p.id === '2'), 'declared 4 bytes, received 3: recorded');
  // Mail: thread seen in two folders counted once; bodies stored; unreadable body recorded; attachment linked.
  const mail = w.rpc.filter(c => c.fn === 'pd_export_upsert_mail').flatMap(c => c.args.p_rows);
  assert.deepEqual(mail.map(m => m.id).sort(), [900, 901, 902, 950], 'customer threads plus a colleague email linked to a deal; no newsletter, no draft, no duplicate');
  assert.ok(!w.calls.some(c => c.query.includes('folder=drafts')), 'drafts folder is not read by default');
  assert.ok(!w.calls.some(c => c.path === '/v1/mailbox/mailMessages/903'), 'no body is fetched for out-of-scope mail');
  assert.ok(!JSON.stringify(w.rpc).includes('news@shop.invalid') && !JSON.stringify(w.rpc).includes('private-invoice'), 'nothing of out-of-scope mail is stored');
  assert.equal(mail.find(m => m.id === 902).payload.scope_reason, 'known_person_email');
  assert.equal(mail.find(m => m.id === 900).payload.scope_reason, 'linked_record');
  assert.deepEqual(result.summary.excluded, { mail_scope: 'customer', drafts: 'not read', threads_out_of_scope: 1, messages_out_of_scope: 1, attachments_out_of_scope: 2 });
  const other = mail.find(m => m.id === 950);
  assert.equal(other.mailbox_user_id, 12); assert.equal(other.body_status, 'failed'); assert.equal(other.folder, 'linked:deals');
  assert.equal(result.summary.mail.linked_from_other_mailboxes, 1);
  assert.equal(mail.find(m => m.id === 900).body_status, 'stored');
  assert.deepEqual(mail.find(m => m.id === 900).attachment_file_ids, [2]);
  assert.equal(mail.find(m => m.id === 901).body_status, 'empty');
  assert.equal(mail.find(m => m.id === 902).body_status, 'failed');
  assert.ok(problems.some(p => p.kind === 'mail_body_unavailable' && p.id === '902'));
  assert.ok(problems.some(p => p.kind === 'linked_mail_body_unavailable' && p.id === '950'));
  assert.equal(result.summary.retries, 6, 'one 429 retried, plus five retries on the failing download before it is recorded');
  assert.equal(w.calls.filter(c => c.path === '/v1/files/3/download').length, 6);
  assert.ok(w.rpc.every(x => x.headers.apiKeyMatches && !x.headers.hasAuthorization),
    'new sb_secret keys are sent on apikey only, never as Bearer JWTs');
  assert.ok(w.uploads.every(x => x.headers.apiKeyMatches && !x.headers.hasAuthorization),
    'Storage uploads also use apikey only for new secret keys');
  assert.equal(w.rpc.at(-1).fn, 'pd_export_reconcile');
});

test('mail scope "all" with drafts keeps every thread and its attachments, when explicitly asked', async () => {
  const w = fakeWorld();
  const { result } = await run(w, { mode: 'full', mailScope: 'all', includeDrafts: true });
  const mail = w.rpc.filter(c => c.fn === 'pd_export_upsert_mail').flatMap(c => c.args.p_rows);
  assert.deepEqual(mail.map(m => m.id).sort(), [900, 901, 902, 903, 904, 950]);
  assert.equal(result.summary.excluded.attachments_out_of_scope, 0);
  assert.ok(w.uploads.some(u => u.path === 'files/5/private-invoice.pdf'));
  await assert.rejects(createExporter(ENV, { fetch: w.fetch, log: quiet, sleep: async () => {} }).run({ mode: 'full', mailScope: 'everything' }), /mail scope/);
});

test('archived deals: the first route that answers is used; if none answers it is reported, never silently empty', async () => {
  const v1 = fakeWorld({ archivedDealsRoute: '/v1/deals/archived' });
  await run(v1, { mode: 'full', only: ['deals'] });
  const deals = v1.rpc.filter(c => c.fn === 'pd_export_upsert_records').flatMap(c => c.args.p_rows);
  assert.ok(deals.some(d => d.id === '60' && d.archived));
  const none = fakeWorld({ archivedDealsRoute: '/nowhere' });
  await run(none, { mode: 'full', only: ['deals'] });
  assert.ok(none.rpc.some(c => c.fn === 'pd_export_problem' && c.args.p.kind === 'archived_deals_not_retrievable'));
});

test('sample mode: small, limited per list, still exercises files and mail', async () => {
  const w = fakeWorld();
  const { result } = await run(w, { mode: 'sample', sample: 2 });
  const recs = w.rpc.filter(c => c.fn === 'pd_export_upsert_records').flatMap(c => c.args.p_rows);
  assert.equal(recs.filter(r => r.entity === 'persons').length, 2);
  assert.ok(w.rpc.filter(c => c.fn === 'pd_export_upsert_file').length <= 2);
  assert.equal(w.rpc.find(c => c.fn === 'pd_export_start_run').args.p_mode, 'sample');
  assert.ok(result.summary.mail.threads <= 4);
});

test('a non-admin token is reported, and a rejected token stops before anything is written', async () => {
  const w = fakeWorld({ admin: false });
  await run(w, { mode: 'sample', sample: 1 });
  assert.ok(w.rpc.some(c => c.fn === 'pd_export_problem' && c.args.p.kind === 'token_not_admin'));
  const rejected = { fetch: async (u, i) => (String(u).includes('pipedrive') ? new Response('no', { status: 401 }) : new Response('"x"')) };
  await assert.rejects(createExporter(ENV, { fetch: rejected.fetch, log: quiet, sleep: async () => {} }).run({ mode: 'full' }), /token rejected/);
});
