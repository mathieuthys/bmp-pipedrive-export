// BMP Pipedrive -> STAGING exporter (read-only towards Pipedrive; writes only to the separate staging Supabase project).
//
// Reads every object type BMP uses, including archived leads and deals, file contents and the synced email history,
// and stores them exactly as Pipedrive returns them with their original ids. Anything it cannot read is recorded in
// pd_export.problems: nothing is skipped silently. Prints counts only (no names, emails, phones or bodies).
//
// Credentials come only from environment variables (GitHub Actions environment secrets or a local shell):
//   PIPEDRIVE_API_TOKEN       Pipedrive personal API token of the exporting user (an administrator)
//   PIPEDRIVE_COMPANY_DOMAIN  e.g. buymarbellaproperty  (https://<domain>.pipedrive.com)
//   STAGING_SUPABASE_URL      https://nvvncgshfjjlphfxjvxq.supabase.co   (the only accepted value; every other project is refused)
//   STAGING_SERVICE_ROLE_KEY  service_role key of the STAGING project
// Mail: --mail-scope customer (default: only threads linked to Pipedrive records or exported persons) | all; --include-drafts.
// Usage: node exporter.mjs --mode sample [--sample 5]   |   node exporter.mjs --mode full   |   node exporter.mjs --reconcile <run id>
import { createHash } from 'node:crypto';

export const VERSION = 'pd-staging-export 1.1.0';
// The production BMP Supabase project. The exporter refuses to write there.
export const PRODUCTION_PROJECT_REFS = ['wmhfpubkuypixomdjxbz'];  // supabase/config.toml project_id
// The ONLY project the exporter may write to: bmp-pipedrive-staging (West EU, Ireland). Every other project is refused.
export const STAGING_PROJECT_REF = 'nvvncgshfjjlphfxjvxq';
export const STAGING_HOST = `${STAGING_PROJECT_REF}.supabase.co`;

const RECORD_SEGMENTS = [
  // configuration and users
  { entity: 'users', path: '/v1/users', mode: 'single' },
  { entity: 'pipelines', path: '/api/v2/pipelines', mode: 'cursor' },
  { entity: 'stages', path: '/api/v2/stages', mode: 'cursor' },
  { entity: 'dealFields', path: '/v1/dealFields', mode: 'offset' },
  { entity: 'personFields', path: '/v1/personFields', mode: 'offset' },
  { entity: 'organizationFields', path: '/v1/organizationFields', mode: 'offset' },
  { entity: 'activityFields', path: '/v1/activityFields', mode: 'offset' },
  { entity: 'noteFields', path: '/v1/noteFields', mode: 'single', optional: true },
  { entity: 'leadLabels', path: '/v1/leadLabels', mode: 'single' },
  { entity: 'leadSources', path: '/v1/leadSources', mode: 'single', optional: true },
  { entity: 'activityTypes', path: '/v1/activityTypes', mode: 'single' },
  { entity: 'filters', path: '/v1/filters', mode: 'single', optional: true },
  { entity: 'products', path: '/api/v2/products', mode: 'cursor', optional: true },
  // people and organisations (Pipedrive has no archived people; deleted people are not listed by the API)
  { entity: 'persons', path: '/api/v2/persons', mode: 'cursor' },
  { entity: 'organizations', path: '/api/v2/organizations', mode: 'cursor' },
  // leads: active and archived
  { entity: 'leads', segment: 'not_archived', path: '/v1/leads', mode: 'offset', params: { archived_status: 'not_archived' } },
  { entity: 'leads', segment: 'archived', path: '/v1/leads', mode: 'offset', params: { archived_status: 'archived' }, archived: true },
  // deals: every status, then archived through every documented route (the first that answers is used; the others are
  // recorded as unavailable), then deals deleted in the last 30 days
  { entity: 'deals', segment: 'open', path: '/api/v2/deals', mode: 'cursor', params: { status: 'open' } },
  { entity: 'deals', segment: 'won', path: '/api/v2/deals', mode: 'cursor', params: { status: 'won' } },
  { entity: 'deals', segment: 'lost', path: '/api/v2/deals', mode: 'cursor', params: { status: 'lost' } },
  { entity: 'deals', segment: 'archived', path: '/api/v2/deals/archived', mode: 'cursor', archived: true, optional: true, group: 'archived_deals' },
  { entity: 'deals', segment: 'archived', path: '/v1/deals/archived', mode: 'offset', archived: true, optional: true, group: 'archived_deals' },
  { entity: 'deals', segment: 'archived', path: '/api/v2/deals', mode: 'cursor', params: { is_archived: 'true' }, archived: true, optional: true, group: 'archived_deals' },
  { entity: 'deals', segment: 'deleted', path: '/v1/deals', mode: 'offset', params: { status: 'deleted' }, deleted: true, optional: true },
  // activities and notes
  { entity: 'activities', path: '/api/v2/activities', mode: 'cursor' },
  { entity: 'notes', path: '/v1/notes', mode: 'offset' },
];
// Drafts are unsent and often personal: read only with --include-drafts.
const MAIL_FOLDERS = ['inbox', 'sent', 'archive'];

export function sha256(data) { return createHash('sha256').update(data).digest('hex'); }

export function makeRedactor(secrets) {
  const list = secrets.filter(s => s && s.length >= 8);
  return text => list.reduce((t, s) => t.split(s).join('[redacted]'), String(text ?? ''));
}

export function checkConfig(env) {
  const missing = ['PIPEDRIVE_API_TOKEN', 'PIPEDRIVE_COMPANY_DOMAIN', 'STAGING_SUPABASE_URL', 'STAGING_SERVICE_ROLE_KEY'].filter(k => !env[k]);
  if (missing.length) throw new Error('Missing settings: ' + missing.join(', ') + ' (set them as secrets, never in files or chat)');
  let url;
  try { url = new URL(env.STAGING_SUPABASE_URL); } catch { throw new Error('Refusing: STAGING_SUPABASE_URL is not a valid URL'); }
  if (PRODUCTION_PROJECT_REFS.some(ref => url.hostname.includes(ref)) || /buymarbellaproperty/i.test(url.hostname))
    throw new Error('Refusing: STAGING_SUPABASE_URL is the production BMP project');
  // Allow-list, not deny-list: exactly https://nvvncgshfjjlphfxjvxq.supabase.co, no other host, port, credentials or path.
  if (url.protocol !== 'https:') throw new Error('Refusing: STAGING_SUPABASE_URL must use https');
  if (url.hostname.toLowerCase() !== STAGING_HOST || url.port !== '' || url.username !== '' || url.password !== ''
      || !['', '/'].includes(url.pathname) || url.search !== '' || url.hash !== '')
    throw new Error(`Refusing: STAGING_SUPABASE_URL must be exactly https://${STAGING_HOST} (staging project only)`);
  // Accept either the new opaque secret key or a legacy service_role JWT, never a publishable/anon key.
  const serviceKey = String(env.STAGING_SERVICE_ROLE_KEY);
  if (serviceKey.startsWith('sb_secret_')) {
    // Opaque secret key: project ownership is enforced by Supabase when the key is used against the allow-listed URL.
  } else {
    const parts = serviceKey.split('.');
    if (parts.length !== 3) throw new Error('STAGING_SERVICE_ROLE_KEY must be an sb_secret_ key or a legacy service_role JWT');
    let claims;
    try { claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString()); }
    catch { throw new Error('STAGING_SERVICE_ROLE_KEY is not a valid service_role JWT'); }
    if (claims.role !== 'service_role') throw new Error('STAGING_SERVICE_ROLE_KEY is not a service_role key');
    if (PRODUCTION_PROJECT_REFS.includes(claims.ref)) throw new Error('Refusing: STAGING_SERVICE_ROLE_KEY belongs to the production BMP project');
    if (claims.ref !== STAGING_PROJECT_REF) throw new Error('Refusing: STAGING_SERVICE_ROLE_KEY belongs to a different project than the staging project');
  }
  if (!/^[a-z0-9-]+$/i.test(env.PIPEDRIVE_COMPANY_DOMAIN)) throw new Error('PIPEDRIVE_COMPANY_DOMAIN must be the bare company name');
}

export function createExporter(env, { fetch = globalThis.fetch, log = env.EXPORT_QUIET === '1' ? () => {} : console.log, sleep = ms => new Promise(r => setTimeout(r, ms)), pipedriveBase } = {}) {
  checkConfig(env);
  const redact = makeRedactor([env.PIPEDRIVE_API_TOKEN, env.STAGING_SERVICE_ROLE_KEY]);
  const say = (...a) => log(redact(a.join(' ')));
  const base = pipedriveBase ?? `https://${env.PIPEDRIVE_COMPANY_DOMAIN}.pipedrive.com`;
  const sb = env.STAGING_SUPABASE_URL.replace(/\/$/, '');
  const stats = { requests: 0, retries: 0 };

  // Pipedrive: GET only, token in a header (never in a URL), retries on 429/5xx with Retry-After.
  async function pd(path, params = {}, { raw = false } = {}) {
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    for (let attempt = 1; ; attempt++) {
      stats.requests++;
      let r;
      try { r = await fetch(url, { method: 'GET', headers: { 'x-api-token': env.PIPEDRIVE_API_TOKEN, Accept: raw ? '*/*' : 'application/json' } }); }
      catch (e) { if (attempt < 5) { stats.retries++; await sleep(2000 * attempt); continue; } return { ok: false, status: 0, error: redact(e.message) }; }
      if ((r.status === 429 || r.status >= 500) && attempt < 6) {
        stats.retries++;
        const wait = Number(r.headers.get('retry-after')) * 1000 || 1500 * attempt;
        await sleep(Math.min(wait, 60000));
        continue;
      }
      if (!r.ok) return { ok: false, status: r.status, error: redact((await r.text()).slice(0, 300)) };
      if (raw) return { ok: true, status: r.status, bytes: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') };
      return { ok: true, status: r.status, body: await r.json() };
    }
  }

  // Supabase's new opaque secret keys are sent on apikey only (they are not JWTs).
  // Legacy service_role JWTs remain supported with both apikey and Authorization: Bearer.
  function supabaseHeaders(extra = {}) {
    const headers = { apikey: env.STAGING_SERVICE_ROLE_KEY, ...extra };
    if (!env.STAGING_SERVICE_ROLE_KEY.startsWith('sb_secret_')) {
      headers.Authorization = 'Bearer ' + env.STAGING_SERVICE_ROLE_KEY;
    }
    return headers;
  }

  // Staging Supabase: RPC and Storage with the STAGING service role key.
  async function rpc(fn, args) {
    const r = await fetch(`${sb}/rest/v1/rpc/${fn}`, { method: 'POST', headers: supabaseHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(args) });
    const text = await r.text();
    if (!r.ok) throw new Error(`staging ${fn} failed (${r.status}): ${redact(text.slice(0, 300))}`);
    return text ? JSON.parse(text) : null;
  }
  async function upload(path, bytes, type) {
    const r = await fetch(`${sb}/storage/v1/object/pipedrive-export/${path.split('/').map(encodeURIComponent).join('/')}`, { method: 'POST',
      headers: supabaseHeaders({ 'x-upsert': 'true', 'Content-Type': type || 'application/octet-stream' }), body: bytes });
    if (!r.ok) throw new Error(`storage upload failed (${r.status}): ${redact((await r.text()).slice(0, 200))}`);
  }

  async function* pages(seg, limit) {
    if (seg.mode === 'single') { const r = await pd(seg.path, seg.params); yield r; return; }
    let start = 0, cursor;
    for (;;) {
      const params = { ...(seg.params ?? {}), limit: Math.min(500, limit ?? 500) };
      if (seg.mode === 'offset') params.start = start; else if (cursor) params.cursor = cursor;
      const r = await pd(seg.path, params);
      yield r;
      if (!r.ok) return;
      const ad = r.body?.additional_data ?? {};
      if (seg.mode === 'offset') {
        const p = ad.pagination ?? {};
        if (!p.more_items_in_collection) return;
        start = p.next_start ?? start + (r.body.data?.length ?? 0);
      } else {
        cursor = ad.next_cursor;
        if (!cursor) return;
      }
    }
  }

  const isArchived = (seg, x) => Boolean(seg.archived || x.is_archived === true || x.archived === true);
  const isDeleted = (seg, x) => Boolean(seg.deleted || x.is_deleted === true || x.active_flag === false || x.status === 'deleted');

  const linkTargets = { deals: new Set(), persons: new Set() };
  const personEmails = new Set(), keptMessages = new Set();
  async function exportRecords(run, sample, only) {
    const counts = {}, answered = new Set();
    for (const seg of RECORD_SEGMENTS) {
      if (only && !only.includes(seg.entity)) continue;
      const key = seg.entity + ':' + (seg.segment ?? 'all');
      if (seg.group && answered.has(seg.group)) { counts[key + ' (' + seg.path + ')'] = 'not needed'; continue; }
      let n = 0, failed = false;
      for await (const r of pages(seg, sample)) {
        if (!r.ok) {
          failed = true;
          await rpc('pd_export_problem', { p_run: run, p: { kind: seg.optional ? 'endpoint_unavailable' : 'http_error', entity: seg.entity,
            segment: key + ' ' + seg.path, http_status: r.status, detail: r.error } });
          break;
        }
        let rows = Array.isArray(r.body?.data) ? r.body.data : r.body?.data ? [r.body.data] : [];
        if (sample) rows = rows.slice(0, Math.max(0, sample - n));
        if (rows.length) {
          await rpc('pd_export_upsert_records', { p_run: run, p_rows: rows.map(x => ({ entity: seg.entity, id: String(x.id ?? x.key ?? sha256(JSON.stringify(x))),
            segment: seg.segment ?? 'all', archived: isArchived(seg, x), deleted: isDeleted(seg, x), payload: x, sha256: sha256(JSON.stringify(x)) })) });
        }
        if (linkTargets[seg.entity]) for (const x of rows) if (x.id != null) linkTargets[seg.entity].add(x.id);
        if (seg.entity === 'persons') for (const x of rows) for (const e of x.emails ?? x.email ?? []) {
          const v = String(e?.value ?? e ?? '').trim().toLowerCase(); if (v.includes('@')) personEmails.add(v);
        }
        n += rows.length;
        if (sample && n >= sample) break;
      }
      if (!failed && seg.group) answered.add(seg.group);
      counts[key + (seg.group ? ' (' + seg.path + ')' : '')] = failed ? (seg.optional ? 'unavailable' : 'FAILED') : n;
      await rpc('pd_export_progress', { p_run: run, p_key: key, p_value: { n, failed } });
      say(`  ${key}${seg.group ? ' ' + seg.path : ''}: ${failed ? (seg.optional ? 'unavailable' : 'FAILED') : n}`);
    }
    if (!only || only.includes('deals')) {
      const archivedAny = [...answered].includes('archived_deals');
      if (!archivedAny) await rpc('pd_export_problem', { p_run: run, p: { kind: 'archived_deals_not_retrievable', entity: 'deals',
        detail: 'None of the archived-deal routes answered for this token. Archived deals are NOT in this export.' } });
    }
    return counts;
  }

  // Files, step 1: list every file (metadata only, kept in memory until the mail scope is known).
  async function listFiles(run, sample) {
    const files = [];
    for await (const r of pages({ path: '/v1/files', mode: 'offset', params: { include_deleted_files: '1' } }, sample)) {
      if (!r.ok) { await rpc('pd_export_problem', { p_run: run, p: { kind: 'http_error', entity: 'files', segment: 'list', http_status: r.status, detail: r.error } }); break; }
      files.push(...(r.body?.data ?? []));
      if (sample && files.length >= sample) break;
    }
    return sample ? files.slice(0, sample) : files;
  }
  const linkedToRecord = f => Boolean(f.person_id || f.org_id || f.deal_id || f.lead_id || f.activity_id || f.note_id || f.product_id);

  // Files, step 2: download and store every file except attachments of emails that were left out by the mail scope.
  async function downloadFiles(run, list, keepMailAttachment) {
    const out = { listed: list.length, stored: 0, failed: 0, remote: 0, deleted_gone: 0, bytes: 0, attachments_out_of_scope: 0 };
    for (const f of list) {
      if (f.mail_message_id && !linkedToRecord(f) && !keepMailAttachment(Number(f.mail_message_id))) { out.attachments_out_of_scope++; continue; }
      const meta = { id: f.id, name: f.name ?? f.file_name, declared_size: f.file_size ?? null, person_id: f.person_id, org_id: f.org_id, deal_id: f.deal_id,
        lead_id: f.lead_id, activity_id: f.activity_id, note_id: f.note_id ?? null, mail_message_id: f.mail_message_id ?? null };
      await rpc('pd_export_upsert_records', { p_run: run, p_rows: [{ entity: 'files', id: String(f.id), segment: 'all', archived: false,
        deleted: f.active_flag === false, payload: f, sha256: sha256(JSON.stringify(f)) }] });
      if (f.remote_location && f.remote_location !== 's3') {
        out.remote++;
        await rpc('pd_export_upsert_file', { p_run: run, p: { ...meta, status: 'skipped_remote_link', error: 'Stored outside Pipedrive (' + f.remote_location + '); link kept in the record' } });
        continue;
      }
      const r = await pd(`/v1/files/${f.id}/download`, {}, { raw: true });
      if (!r.ok) {
        const gone = f.active_flag === false && (r.status === 404 || r.status === 410);
        if (gone) out.deleted_gone++; else out.failed++;
        await rpc('pd_export_upsert_file', { p_run: run, p: { ...meta, status: gone ? 'skipped_deleted' : 'failed', error: `download HTTP ${r.status}` } });
        if (!gone) await rpc('pd_export_problem', { p_run: run, p: { kind: 'download_failed', entity: 'files', id: String(f.id), http_status: r.status, detail: r.error } });
        continue;
      }
      const safe = String(meta.name ?? 'file').replace(/[^\w.\-]+/g, '_').slice(-120);
      const path = `files/${f.id}/${safe}`;
      try { await upload(path, r.bytes, r.type); }
      catch (e) {
        out.failed++;
        await rpc('pd_export_upsert_file', { p_run: run, p: { ...meta, status: 'failed', error: redact(e.message) } });
        await rpc('pd_export_problem', { p_run: run, p: { kind: 'storage_upload_failed', entity: 'files', id: String(f.id), detail: redact(e.message) } });
        continue;
      }
      out.stored++; out.bytes += r.bytes.length;
      if (meta.declared_size != null && Number(meta.declared_size) !== r.bytes.length) {
        await rpc('pd_export_problem', { p_run: run, p: { kind: 'size_mismatch', entity: 'files', id: String(f.id), detail: `declared ${meta.declared_size}, stored ${r.bytes.length}` } });
      }
      await rpc('pd_export_upsert_file', { p_run: run, p: { ...meta, stored_size: r.bytes.length, sha256: sha256(r.bytes), storage_path: path, status: 'stored' } });
    }
    say(`  files: listed ${out.listed}, stored ${out.stored} (${out.bytes} bytes), failed ${out.failed}, remote links ${out.remote}, deleted ${out.deleted_gone}, email attachments left out by scope ${out.attachments_out_of_scope}`);
    return out;
  }

  // Email scope. "customer" (default): a thread is kept when Pipedrive links it to a deal, lead, person or organisation,
  // or when one of its participants is a person in the export. Everything else (newsletters, suppliers, private mail)
  // is not stored at all: only counted. Drafts are not read unless includeDrafts is set. "all" keeps every thread.
  const parties = o => ['to', 'from', 'cc', 'bcc'].flatMap(k => [...(o?.parties?.[k] ?? []), ...(Array.isArray(o?.[k]) ? o[k] : [])]);
  function scopeReason(thread, msgs) {
    if (thread.deal_id || thread.lead_id || thread.person_id || thread.org_id) return 'linked_record';
    for (const p of [...parties(thread), ...msgs.flatMap(parties)]) {
      if (p?.linked_person_id || p?.linked_organization_id) return 'linked_participant';
      const e = String(p?.email_address ?? p?.email ?? '').trim().toLowerCase();
      if (e && personEmails.has(e)) return 'known_person_email';
    }
    return null;
  }

  async function readMessages(run, folder, thread, msgs, attachmentsByMessage, mailboxUserId, out, extra = {}) {
    const rows = [];
    for (const msg of msgs) {
      const full = await pd(`/v1/mailbox/mailMessages/${msg.id}`, { include_body: 1 });
      const body = full.ok ? (full.body?.data?.body ?? null) : null;
      const status = !full.ok ? 'failed' : body ? 'stored' : (full.body?.data?.body_url ? 'unavailable' : 'empty');
      if (status === 'stored') out.bodies++; else if (status !== 'empty') {
        out.bodies_missing++;
        await rpc('pd_export_problem', { p_run: run, p: { kind: extra.problemKind ?? 'mail_body_unavailable', entity: 'mail_messages', id: String(msg.id),
          http_status: full.status, detail: extra.detail ?? full.error ?? 'no body returned' } });
      }
      const hasAtt = Boolean(msg.has_attachments_flag ?? full.body?.data?.has_attachments_flag);
      if (hasAtt) out.with_attachments++;
      rows.push({ id: msg.id, thread_id: thread?.id ?? msg.mail_thread_id ?? null, mailbox_user_id: msg.user_id ?? mailboxUserId, folder,
        sent_at: msg.message_time ?? msg.add_time ?? null, payload: { ...msg, body: undefined, scope_reason: extra.reason },
        body, body_status: status, has_attachments: hasAtt, attachment_file_ids: attachmentsByMessage.get(Number(msg.id)) ?? [] });
      out.messages++; keptMessages.add(Number(msg.id));
    }
    if (rows.length) await rpc('pd_export_upsert_mail', { p_run: run, p_rows: rows });
  }

  async function exportMail(run, sample, attachmentsByMessage, mailboxUserId, { mailScope = 'customer', includeDrafts = false } = {}) {
    const out = { scope: mailScope, drafts: includeDrafts ? 'read' : 'not read', threads: 0, messages: 0, bodies: 0, bodies_missing: 0, with_attachments: 0,
      threads_out_of_scope: 0, messages_out_of_scope: 0, linked_from_other_mailboxes: 0, linked_bodies_stored: 0 };
    const seenThreads = new Set();
    const folders = includeDrafts ? [...MAIL_FOLDERS, 'drafts'] : MAIL_FOLDERS;
    for (const folder of folders) {
      let start = 0, kept = 0, examined = 0;
      for (;;) {
        const r = await pd('/v1/mailbox/mailThreads', { folder, start, limit: 50 });
        if (!r.ok) { await rpc('pd_export_problem', { p_run: run, p: { kind: 'http_error', entity: 'mail_threads', segment: folder, http_status: r.status, detail: r.error } }); break; }
        for (const t of r.body?.data ?? []) {
          if (seenThreads.has(t.id)) continue;
          if (sample && (kept >= sample || examined >= sample * 20)) break;
          seenThreads.add(t.id); examined++;
          const m = await pd(`/v1/mailbox/mailThreads/${t.id}/mailMessages`);
          if (!m.ok) { await rpc('pd_export_problem', { p_run: run, p: { kind: 'http_error', entity: 'mail_messages', id: String(t.id), http_status: m.status, detail: m.error } }); continue; }
          const msgs = m.body?.data ?? [];
          const reason = mailScope === 'all' ? 'scope_all' : scopeReason(t, msgs);
          if (!reason) { out.threads_out_of_scope++; out.messages_out_of_scope += msgs.length; continue; }   // not stored, only counted
          out.threads++; kept++;
          const payload = { ...t, scope_reason: reason };
          await rpc('pd_export_upsert_records', { p_run: run, p_rows: [{ entity: 'mail_threads', id: String(t.id), segment: folder,
            payload, sha256: sha256(JSON.stringify(payload)) }] });
          await readMessages(run, folder, t, msgs, attachmentsByMessage, mailboxUserId, out, { reason });
        }
        const p = r.body?.additional_data?.pagination ?? {};
        if ((sample && (kept >= sample || examined >= sample * 20)) || !p.more_items_in_collection) break;
        start = p.next_start ?? start + 50;
      }
    }

    // Emails that colleagues linked to exported deals and persons: customer conversations by definition. Their bodies
    // normally belong to the colleague's mailbox; whether they open with this token is recorded per message.
    for (const [entity, ids] of Object.entries(linkTargets)) {
      for (const id of ids) {
        let start = 0;
        for (;;) {
          const r = await pd(`/v1/${entity}/${id}/mailMessages`, { start, limit: 100 });
          if (!r.ok) { if (r.status !== 404) await rpc('pd_export_problem', { p_run: run, p: { kind: 'http_error', entity: 'linked_mail', id: entity + ':' + id, http_status: r.status, detail: r.error } }); break; }
          const msgs = (r.body?.data ?? []).map(item => item?.data ?? item).filter(msg => msg?.id && !keptMessages.has(Number(msg.id)));
          for (const msg of msgs) {
            const other = msg.user_id != null && msg.user_id !== mailboxUserId;
            if (other) out.linked_from_other_mailboxes++;
            const before = out.bodies;
            await readMessages(run, 'linked:' + entity, null, [msg], attachmentsByMessage, mailboxUserId, out, { reason: 'linked_' + entity.slice(0, -1),
              problemKind: 'linked_mail_body_unavailable', detail: `linked to ${entity} ${id}, mailbox user ${msg.user_id ?? '?'}` });
            if (out.bodies > before) out.linked_bodies_stored++;
          }
          const p = r.body?.additional_data?.pagination ?? {};
          if (!p.more_items_in_collection) break;
          start = p.next_start ?? start + 100;
        }
      }
    }
    say(`  mail (${mailScope}, drafts ${out.drafts}): threads kept ${out.threads}, messages ${out.messages}, bodies stored ${out.bodies}, bodies missing ${out.bodies_missing}, with attachments ${out.with_attachments}`);
    say(`  mail left out by scope (not stored): threads ${out.threads_out_of_scope}, messages ${out.messages_out_of_scope}; colleague emails linked to deals and persons ${out.linked_from_other_mailboxes}`);
    return out;
  }

  return {
    stats,
    async run({ mode, sample, only, mailScope = 'customer', includeDrafts = false }) {
      if (!['sample', 'full'].includes(mode)) throw new Error('mode must be sample or full');
      if (!['customer', 'all'].includes(mailScope)) throw new Error('mail scope must be customer or all');
      if (mode === 'sample' && !(sample > 0)) sample = 5;
      if (mode === 'full') sample = undefined;
      const me = await pd('/v1/users/me');
      if (!me.ok) throw new Error(`Pipedrive token rejected (HTTP ${me.status})`);
      const isAdmin = Boolean(me.body?.data?.is_admin);
      const run = await rpc('pd_export_start_run', { p_mode: mode, p_sample: sample ?? null, p_company: env.PIPEDRIVE_COMPANY_DOMAIN, p_version: VERSION });
      say(`Run ${run} (${mode}${sample ? ', ' + sample + ' per list' : ''}) as Pipedrive user ${me.body?.data?.id}${isAdmin ? ' (admin)' : ' (NOT admin: other users\' private records may be missing)'}`);
      if (!isAdmin) await rpc('pd_export_problem', { p_run: run, p: { kind: 'token_not_admin', detail: 'Exporting user is not a Pipedrive administrator; records only visible to others may be missing.' } });
      try {
        const want = k => !only || only.includes(k);
        const records = await exportRecords(run, sample, only);
        const fileList = (want('files') || want('mail')) ? await listFiles(run, sample) : [];
        const attachmentsByMessage = fileList.reduce((m, f) => (f.mail_message_id ? m.set(Number(f.mail_message_id), [...(m.get(Number(f.mail_message_id)) ?? []), f.id]) : m), new Map());
        const mail = want('mail') ? await exportMail(run, sample, attachmentsByMessage, me.body?.data?.id, { mailScope, includeDrafts }) : null;
        const keepAttachment = id => mailScope === 'all' || keptMessages.has(id);
        const files = want('files') ? await downloadFiles(run, fileList, keepAttachment) : null;
        const excluded = { mail_scope: mailScope, drafts: includeDrafts ? 'read' : 'not read', threads_out_of_scope: mail?.threads_out_of_scope ?? null,
          messages_out_of_scope: mail?.messages_out_of_scope ?? null, attachments_out_of_scope: files?.attachments_out_of_scope ?? null };
        const summary = { records, files, mail, excluded, requests: stats.requests, retries: stats.retries, exporting_user: me.body?.data?.id, admin: isAdmin };
        await rpc('pd_export_finish_run', { p_run: run, p_status: 'finished', p_summary: summary });
        return { run, summary, reconciliation: await rpc('pd_export_reconcile', { p_run: run }) };
      } catch (e) {
        await rpc('pd_export_finish_run', { p_run: run, p_status: 'failed', p_summary: { error: redact(e.message), requests: stats.requests } }).catch(() => {});
        throw new Error(redact(e.message));
      }
    },
    reconcile: run => rpc('pd_export_reconcile', { p_run: run }),
    retention: () => rpc('pd_export_retention', {}),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = process.argv.slice(2), opt = k => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  try {
    const ex = createExporter(process.env);
    if (a.includes('--retention')) { console.log(JSON.stringify(await ex.retention())); process.exit(0); }   // dates and counts only
    const result = opt('--reconcile') ? { reconciliation: await ex.reconcile(opt('--reconcile')) }
      : await ex.run({ mode: opt('--mode'), sample: Number(opt('--sample') ?? 0), only: opt('--only')?.split(','),
          mailScope: opt('--mail-scope') ?? 'customer', includeDrafts: a.includes('--include-drafts') });
    // Quiet mode (CI): print only the run id and status; counts stay in the staging database (runs.summary, pd_export_reconcile).
    console.log(process.env.EXPORT_QUIET === '1' ? JSON.stringify({ run: result.run ?? null, status: 'finished' }) : JSON.stringify(result, null, 2));
  } catch (e) {
    console.error('Export stopped: ' + makeRedactor([process.env.PIPEDRIVE_API_TOKEN, process.env.STAGING_SERVICE_ROLE_KEY])(e.message));
    process.exit(1);
  }
}
