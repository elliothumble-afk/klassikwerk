// Phase 9f — resale_commission.earned event.
//
// ECD Connect sends a new webhook event when a car it brokered on
// consignment sells. HH stores it in the same commissions table as
// quote-based commissions (source='resale', quote_id=null, amount
// comes straight from Connect — HH never recalculates). HH still owns
// 'paid'.
//
// This spec exercises the handler end-to-end against the live edge
// function:
//   1. processed  — signed sample with a known rep stores the row
//                   with status='earned' + description.
//   2. duplicate  — same event_id replayed returns {result:'duplicate'}
//                   and does not change the stored row.
//   3. unknown rep — rep_email that doesn't resolve stores the row
//                    with profile_id=null + needs_review=true.
//   4. bad signature — HMAC mismatch returns 401, no DB side effect.

import { test, expect } from '@playwright/test'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const SUPABASE_URL = 'https://vvuccbskbswtfvxplxxm.supabase.co'
const PROJECT_REF  = 'vvuccbskbswtfvxplxxm'
const MGMT_URL     = `https://api.supabase.com/v1/projects/${PROJECT_REF}/database/query`

function accessToken(): string {
  const env = process.env.SUPABASE_ACCESS_TOKEN
  if (env) return env
  const p = path.join(os.homedir(), '.supabase', 'access-token')
  if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim()
  throw new Error('SUPABASE_ACCESS_TOKEN or ~/.supabase/access-token required')
}

async function sql<T = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
  const bound = params.length === 0 ? query : query.replace(/\$(\d+)/g, (_, n) => {
    const v = params[Number(n) - 1]
    if (v == null) return 'null'
    if (typeof v === 'number') return String(v)
    if (typeof v === 'boolean') return v ? 'true' : 'false'
    return `'${String(v).replace(/'/g, "''")}'`
  })
  const res = await fetch(MGMT_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query: bound }),
  })
  if (!res.ok) throw new Error(`mgmt SQL failed ${res.status}: ${await res.text()}`)
  return (await res.json()) as T[]
}

async function sqlOne<T = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T | null> {
  const rows = await sql<T>(query, params)
  return rows[0] ?? null
}

function hmac(secret: string, body: string): string {
  return crypto.createHmac('sha256', secret).update(body).digest('hex')
}

async function post(builderId: string, signature: string, body: string) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/builder-webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Builder-Id': builderId,
      'X-Builder-Signature': `sha256=${signature}`,
    },
    body,
  })
  const text = await res.text()
  let json: unknown = null
  try { json = JSON.parse(text) } catch { /* plain text tolerated */ }
  return { status: res.status, body: json ?? text }
}

async function postSigned(builderId: string, secret: string, envelope: unknown) {
  const body = JSON.stringify(envelope)
  return post(builderId, hmac(secret, body), body)
}

test('resale_commission.earned: processed, duplicate, unknown rep flagged, bad sig', async () => {
  test.setTimeout(120_000)

  const builder = await sqlOne<{ id: string }>(
    `select id::text from builders where active = true limit 1`)
  if (!builder) throw new Error('need an active builder')
  const builderId = builder.id
  const secret = crypto.randomBytes(32).toString('hex')
  await sql(
    `insert into builder_secrets (builder_id, webhook_secret) values ($1, $2)
       on conflict (builder_id) do update set webhook_secret = excluded.webhook_secret`,
    [builderId, secret])

  // Known rep — any active staff profile with an auth user. We want
  // a stable profile_id to assert against.
  const rep = await sqlOne<{ profile_id: string; email: string }>(
    `select p.id::text as profile_id, u.email
       from profiles p join auth.users u on u.id = p.user_id
      where p.role in ('ops','operator') and p.active and u.email is not null
      order by p.updated_at desc limit 1`)
  if (!rep) throw new Error('need an active staff profile with email')

  const runId = crypto.randomBytes(3).toString('hex')
  const listingId = `11111111-1111-1111-1111-${runId.padStart(12, '0')}`
  const extKnown   = `hh-resale-${listingId}`
  const extUnknown = `hh-resale-${listingId.replace(/^1/, '2')}`

  const cleanup = async () => {
    await sql(`delete from builder_webhook_events where builder_id = $1 and event_id like 'evt-${runId}-%'`, [builderId])
    await sql(`delete from commissions where builder_id = $1 and external_id in ($2, $3)`,
      [builderId, extKnown, extUnknown])
  }

  try {
    await cleanup()

    // ─── 1. processed with known rep ─────────────────────────────────
    const payload1 = {
      external_id: extKnown,
      source: 'resale',
      rep_email: rep.email,
      status: 'earned',
      amount_cents: 4_250_00,
      earned_at: new Date().toISOString(),
      description: `1993 Land Rover RRC — resale commission (${runId})`,
    }
    const r1 = await postSigned(builderId, secret, {
      event_id: `evt-${runId}-r1`,
      event_type: 'resale_commission.earned',
      payload: payload1,
    })
    expect(r1.status, `body: ${JSON.stringify(r1.body)}`).toBe(200)
    expect((r1.body as { ok?: boolean }).ok).toBe(true)
    expect((r1.body as { result?: string }).result).toBe('processed')
    const stored = await sqlOne<{
      id: string; source: string; status: string; profile_id: string | null;
      quote_id: string | null; needs_review: boolean; amount_cents: number;
      description: string | null;
    }>(
      `select id::text, source, status, profile_id::text, quote_id::text,
              needs_review, amount_cents, description
         from commissions where builder_id = $1 and external_id = $2`,
      [builderId, extKnown])
    expect(stored, 'resale row stored').not.toBeNull()
    expect(stored!.source).toBe('resale')
    expect(stored!.status).toBe('earned')
    expect(stored!.profile_id).toBe(rep.profile_id)
    expect(stored!.quote_id).toBeNull()
    expect(stored!.needs_review).toBe(false)
    expect(stored!.amount_cents).toBe(4_250_00)
    expect(stored!.description).toBe(payload1.description)

    // ─── 2. duplicate event_id → 'duplicate', no mutation ─────────────
    const r2 = await postSigned(builderId, secret, {
      event_id: `evt-${runId}-r1`,  // same event_id
      event_type: 'resale_commission.earned',
      payload: { ...payload1, amount_cents: 999_999_99 },
    })
    expect(r2.status).toBe(200)
    expect((r2.body as { result?: string }).result).toBe('duplicate')
    const unchanged = await sqlOne<{ amount_cents: number }>(
      `select amount_cents from commissions where id = $1`, [stored!.id])
    expect(unchanged!.amount_cents).toBe(4_250_00)

    // ─── 3. unknown rep_email → Unassigned + needs_review=true ────────
    const r3 = await postSigned(builderId, secret, {
      event_id: `evt-${runId}-r2`,
      event_type: 'resale_commission.earned',
      payload: {
        external_id: extUnknown,
        source: 'resale',
        rep_email: 'not-a-real-hh-rep@humblehouseauto.com',
        status: 'earned',
        amount_cents: 3_000_00,
        earned_at: new Date().toISOString(),
        description: `1987 Defender 90 — resale commission (${runId})`,
      },
    })
    expect(r3.status).toBe(200)
    expect((r3.body as { result?: string }).result).toBe('processed')
    const flagged = await sqlOne<{ profile_id: string | null; needs_review: boolean; source: string }>(
      `select profile_id::text, needs_review, source from commissions
         where builder_id = $1 and external_id = $2`,
      [builderId, extUnknown])
    expect(flagged!.profile_id).toBeNull()
    expect(flagged!.needs_review).toBe(true)
    expect(flagged!.source).toBe('resale')

    // ─── 4. bad signature → 401, no DB write ─────────────────────────
    const badBody = JSON.stringify({
      event_id: `evt-${runId}-bad`,
      event_type: 'resale_commission.earned',
      payload: { external_id: `hh-resale-badsig-${runId}`, source: 'resale',
                 amount_cents: 1_00, status: 'earned' },
    })
    const bad = await post(builderId, hmac('wrong-secret', badBody), badBody)
    expect(bad.status).toBe(401)
    const badRow = await sqlOne<{ id: string }>(
      `select id::text from builder_webhook_events
         where builder_id = $1 and event_id = $2`,
      [builderId, `evt-${runId}-bad`])
    expect(badRow).toBeNull()
  } finally {
    await cleanup()
  }
})
