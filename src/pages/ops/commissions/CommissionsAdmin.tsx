import { useMemo, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import { Download, Check } from 'lucide-react'
import { supabase } from '@/lib/supabase'
import { useAuth } from '@/hooks/useAuth'
import { Spinner } from '@/components/ui/Spinner'
import {
  composeBuilderCommissionDescription, commissionSourceLabel,
  type CommissionSource,
} from '@/lib/commissionDisplay'

interface Row {
  id: string
  builder_id: string
  profile_id: string | null
  quote_id: string | null
  external_id: string | null
  source: CommissionSource
  description: string | null
  amount_cents: number
  status: 'pending' | 'earned' | 'paid' | 'void'
  earned_at: string | null
  paid_at: string | null
  paid_reference: string | null
  conflict: boolean
  needs_review: boolean
  notes: string | null
  builder: { name: string } | null
  rep: { full_name: string | null; user_id: string | null } | null
  rep_email?: string | null
  // Joined from the linked quote so builder-source rows can show a
  // composed description ("<customer> — <platform> · <ref> — $<total>")
  // even when Connect didn't include one on the commission payload.
  // Resale rows have no quote; description names the car directly.
  quote: {
    external_id: string | null
    price_cents: number
    total_cents: number | null
    external_platform_name: string | null
    platform: { name: string } | null
    lead: { customer: { full_name: string | null } | null } | null
  } | null
}

function describeRow(r: Row): string {
  if (r.description && r.description.trim()) return r.description
  if (r.source === 'builder' && r.quote) {
    const composed = composeBuilderCommissionDescription({
      customer_name: r.quote.lead?.customer?.full_name ?? null,
      platform_name: r.quote.platform?.name ?? r.quote.external_platform_name ?? null,
      external_id: r.quote.external_id,
      total_cents: r.quote.total_cents,
      price_cents: r.quote.price_cents,
    })
    if (composed) return composed
  }
  return '—'
}

function sourceBadgeBg(source: CommissionSource): string {
  switch (source) {
    case 'builder': return '#DCE6F0'  // Connect blue-grey
    case 'resale':  return '#E6DCE6'  // Resale muted mauve
    case 'native':  return '#E4E1D4'  // Native warm neutral
  }
}

// Reps are read from the staff_profiles view so we can fall back
// to email when full_name is null. Inactive profiles are hidden.
interface RepOpt { id: string; full_name: string | null; email: string | null; active: boolean }

function repLabel(r: Pick<RepOpt, 'full_name' | 'email'> | undefined | null): string {
  if (!r) return 'Unassigned'
  return r.full_name?.trim() || r.email?.trim() || 'Unknown'
}

const STATUSES = ['pending', 'earned', 'paid', 'void'] as const
const UNASSIGNED_VALUE = '__unassigned__'

export function CommissionsAdmin() {
  const qc = useQueryClient()
  const { profile: me } = useAuth()
  const [repFilter, setRepFilter] = useState<string>('')
  const [builderFilter, setBuilderFilter] = useState<string>('')
  const [statusFilter, setStatusFilter] = useState<string>('')
  const [fromDate, setFromDate] = useState<string>('')
  const [toDate, setToDate] = useState<string>('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [paidRef, setPaidRef] = useState<string>('')
  const [paidDate, setPaidDate] = useState<string>(() => new Date().toISOString().slice(0, 10))
  const [bulkRep, setBulkRep] = useState<string>('')
  const [err, setErr] = useState<string | null>(null)

  const { data: rows, isLoading } = useQuery({
    queryKey: ['commissions-admin', repFilter, builderFilter, statusFilter, fromDate, toDate],
    queryFn: async () => {
      let q = supabase.from('commissions').select(`
        id, builder_id, profile_id, quote_id, external_id, source,
        description, amount_cents, status, earned_at, paid_at,
        paid_reference, conflict, needs_review, notes,
        builder:builders(name),
        rep:profiles!commissions_profile_id_fkey(full_name, user_id),
        quote:quotes!commissions_quote_id_fkey(external_id, price_cents, total_cents, external_platform_name,
          platform:catalog_platforms(name),
          lead:leads(customer:customers(full_name)))
      `).order('earned_at', { ascending: false, nullsFirst: false })
      if (repFilter) q = q.eq('profile_id', repFilter)
      if (builderFilter) q = q.eq('builder_id', builderFilter)
      if (statusFilter) q = q.eq('status', statusFilter)
      if (fromDate) q = q.gte('earned_at', fromDate)
      if (toDate) q = q.lte('earned_at', `${toDate}T23:59:59`)
      const { data, error } = await q
      if (error) throw error
      return (data ?? []) as unknown as Row[]
    },
  })

  const { data: builders } = useQuery({
    queryKey: ['commissions-builders'],
    queryFn: async () => {
      const { data } = await supabase.from('builders').select('id, name').order('name')
      return (data ?? []) as { id: string; name: string }[]
    },
  })

  // Reps = any active staff profile (ops rep or operator). Sourced
  // from the staff_profiles view so we can fall back to email when
  // full_name is null; the Users admin page keeps active in sync.
  const { data: reps } = useQuery<RepOpt[]>({
    queryKey: ['commissions-reps'],
    queryFn: async () => {
      const { data } = await supabase.from('staff_profiles')
        .select('id, full_name, email, active')
        .in('role', ['ops', 'operator'])
        .eq('active', true)
      const rows = (data ?? []) as RepOpt[]
      rows.sort((a, b) => repLabel(a).localeCompare(repLabel(b)))
      return rows
    },
  })
  const repById = useMemo(() => {
    const m = new Map<string, RepOpt>()
    for (const r of reps ?? []) m.set(r.id, r)
    return m
  }, [reps])

  // Totals: Unpaid (= pending + earned) / Paid / Total per rep.
  const totals = useMemo(() => {
    const per = new Map<string, { name: string; unpaid: number; paid: number }>()
    for (const r of rows ?? []) {
      const key = r.profile_id ?? 'unassigned'
      const name = r.profile_id ? repLabel(repById.get(r.profile_id) ?? { full_name: r.rep?.full_name ?? null, email: null }) : 'Unassigned'
      const b = per.get(key) ?? { name, unpaid: 0, paid: 0 }
      if (r.status === 'paid') b.paid += r.amount_cents
      else if (r.status === 'pending' || r.status === 'earned') b.unpaid += r.amount_cents
      per.set(key, b)
    }
    return [...per.values()].sort((a, b) => (b.unpaid + b.paid) - (a.unpaid + a.paid))
  }, [rows, repById])

  function appendNote(existing: string | null, line: string): string {
    const stamp = `[${new Date().toISOString().slice(0, 10)} by ${me?.full_name ?? 'ops'}]`
    const entry = `${stamp} ${line}`
    return existing ? `${existing}\n${entry}` : entry
  }

  // Reassign one row; logs the from/to in notes.
  const reassign = useMutation({
    mutationFn: async ({ row, next }: { row: Row; next: string | null }) => {
      const fromName = row.profile_id ? repLabel(repById.get(row.profile_id) ?? { full_name: row.rep?.full_name ?? null, email: null }) : 'Unassigned'
      const toName   = next ? repLabel(repById.get(next)) : 'Unassigned'
      const upd = await supabase.from('commissions')
        .update({
          profile_id: next,
          notes: appendNote(row.notes, `reassigned from ${fromName} → ${toName}`),
        } as never)
        .eq('id', row.id)
      if (upd.error) throw upd.error
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['commissions-admin'] })
      qc.invalidateQueries({ queryKey: ['dashboard'] })
      qc.invalidateQueries({ queryKey: ['ops-me-commissions'] })
    },
    onError: (e: Error) => setErr(e.message),
  })

  // Bulk reassign the current selection; notes-logged per row.
  const bulkReassign = useMutation({
    mutationFn: async (next: string | null) => {
      if (selected.size === 0) throw new Error('No rows selected')
      const toName = next ? repLabel(repById.get(next)) : 'Unassigned'
      const targets = (rows ?? []).filter(r => selected.has(r.id))
      for (const row of targets) {
        const fromName = row.profile_id ? repLabel(repById.get(row.profile_id) ?? { full_name: row.rep?.full_name ?? null, email: null }) : 'Unassigned'
        const upd = await supabase.from('commissions')
          .update({
            profile_id: next,
            notes: appendNote(row.notes, `bulk-reassigned from ${fromName} → ${toName}`),
          } as never)
          .eq('id', row.id)
        if (upd.error) throw upd.error
      }
    },
    onSuccess: () => {
      setBulkRep('')
      qc.invalidateQueries({ queryKey: ['commissions-admin'] })
      qc.invalidateQueries({ queryKey: ['dashboard'] })
      qc.invalidateQueries({ queryKey: ['ops-me-commissions'] })
    },
    onError: (e: Error) => setErr(e.message),
  })

  const markPaid = useMutation({
    mutationFn: async () => {
      if (selected.size === 0) throw new Error('No rows selected')
      // Void commissions are closed — Mark paid must not touch them.
      // Checkbox is disabled for void, but belt-and-braces: filter
      // again at the DB call in case the UI is ever bypassed.
      const nowDate = paidDate || new Date().toISOString().slice(0, 10)
      const upd = await supabase.from('commissions')
        .update({
          status: 'paid',
          paid_at: `${nowDate}T00:00:00Z`,
          paid_reference: paidRef || null,
        } as never)
        .in('id', Array.from(selected))
        .neq('status', 'void')
        .neq('status', 'paid')
      if (upd.error) throw upd.error
    },
    onSuccess: () => {
      setSelected(new Set()); setPaidRef('')
      qc.invalidateQueries({ queryKey: ['commissions-admin'] })
      qc.invalidateQueries({ queryKey: ['dashboard'] })
      qc.invalidateQueries({ queryKey: ['ops-me-commissions'] })
    },
    onError: (e: Error) => setErr(e.message),
  })

  function exportCsv() {
    const header = ['id', 'builder', 'rep', 'source', 'status', 'amount_cents', 'description', 'earned_at', 'paid_at', 'paid_reference', 'external_id', 'conflict', 'needs_review']
    const lines = [header.join(',')]
    for (const r of rows ?? []) {
      const cells = [
        r.id, r.builder?.name ?? '', r.rep?.full_name ?? '',
        commissionSourceLabel(r.source), r.status, String(r.amount_cents),
        JSON.stringify(describeRow(r)), r.earned_at ?? '',
        r.paid_at ?? '', r.paid_reference ?? '', r.external_id ?? '',
        String(r.conflict), String(r.needs_review),
      ]
      lines.push(cells.map(c => typeof c === 'string' && c.includes(',') ? `"${c.replace(/"/g, '""')}"` : c).join(','))
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `commissions-${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
  }

  function toggle(id: string) {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  return (
    <div className="p-8">
      <div className="max-w-6xl mx-auto">
        <h1 className="text-2xl mb-6" style={{ fontFamily: 'var(--font-display)' }}>Commissions</h1>
        <div className="flex gap-3 flex-wrap mb-4 text-sm">
          <select value={repFilter} onChange={e => setRepFilter(e.target.value)} className="border border-[var(--color-border)] rounded px-2 py-1">
            <option value="">All reps</option>
            {(reps ?? []).map(r => <option key={r.id} value={r.id}>{repLabel(r)}</option>)}
          </select>
          <select value={builderFilter} onChange={e => setBuilderFilter(e.target.value)} className="border border-[var(--color-border)] rounded px-2 py-1">
            <option value="">All builders</option>
            {(builders ?? []).map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} className="border border-[var(--color-border)] rounded px-2 py-1">
            <option value="">All statuses</option>
            {STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
          <input type="date" value={fromDate} onChange={e => setFromDate(e.target.value)} className="border border-[var(--color-border)] rounded px-2 py-1" />
          <input type="date" value={toDate} onChange={e => setToDate(e.target.value)} className="border border-[var(--color-border)] rounded px-2 py-1" />
          <button onClick={exportCsv} className="inline-flex items-center gap-1 text-xs border border-[var(--color-border)] rounded px-2 py-1">
            <Download size={11} /> CSV
          </button>
        </div>

        {totals.length > 0 && (
          <div className="rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface)] p-4 mb-5">
            <h2 className="text-sm font-medium mb-3">Totals per rep</h2>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-[var(--color-muted)]">
                  <th className="text-left py-1">Rep</th>
                  <th className="text-right py-1">Unpaid</th>
                  <th className="text-right py-1">Paid</th>
                  <th className="text-right py-1">Total</th>
                </tr>
              </thead>
              <tbody>
                {totals.map(t => (
                  <tr key={t.name} className="border-t border-[var(--color-border)]">
                    <td className="py-1.5">{t.name}</td>
                    <td className="py-1.5 text-right">${(t.unpaid / 100).toLocaleString()}</td>
                    <td className="py-1.5 text-right">${(t.paid / 100).toLocaleString()}</td>
                    <td className="py-1.5 text-right font-medium">${((t.unpaid + t.paid) / 100).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/*
          Sticky selection bar. Shows as soon as one row is checked.
          Lives above the table scroll so it's always visible, no
          matter how far down the user scrolls.
        */}
        {selected.size > 0 && (
          <div className="sticky top-0 z-10 rounded-[var(--radius-md)] border border-[var(--color-accent)]/40 bg-[var(--color-accent)]/10 backdrop-blur p-3 mb-4 text-sm flex items-center gap-2 flex-wrap shadow-sm">
            <span className="font-medium">{selected.size} selected</span>
            <span className="h-4 w-px bg-[var(--color-border)]" />
            <span className="text-xs text-[var(--color-muted)]">Reassign</span>
            <select value={bulkRep} onChange={e => setBulkRep(e.target.value)} className="border border-[var(--color-border)] rounded px-2 py-1 bg-white">
              <option value="">Pick a rep…</option>
              <option value={UNASSIGNED_VALUE}>Unassigned</option>
              {(reps ?? []).map(r => <option key={r.id} value={r.id}>{repLabel(r)}</option>)}
            </select>
            <button
              onClick={() => bulkReassign.mutate(bulkRep === UNASSIGNED_VALUE ? null : bulkRep)}
              disabled={!bulkRep || bulkReassign.isPending}
              className="h-8 px-3 rounded border border-[var(--color-border)] bg-white disabled:opacity-50"
            >
              {bulkReassign.isPending ? 'Assigning…' : 'Apply'}
            </button>
            <span className="h-4 w-px bg-[var(--color-border)]" />
            <input value={paidRef} onChange={e => setPaidRef(e.target.value)} placeholder="Payment reference" className="border border-[var(--color-border)] rounded px-2 py-1 flex-1 min-w-[160px] bg-white" />
            <input type="date" value={paidDate} onChange={e => setPaidDate(e.target.value)} className="border border-[var(--color-border)] rounded px-2 py-1 bg-white" />
            <button onClick={() => markPaid.mutate()} disabled={markPaid.isPending}
              className="h-8 px-3 rounded bg-[var(--color-accent)] text-white inline-flex items-center gap-1 disabled:opacity-50">
              {markPaid.isPending && <Spinner size={11} />}<Check size={11} /> Mark paid
            </button>
          </div>
        )}
        {err && <p className="text-xs text-[var(--color-danger)] mb-3">{err}</p>}

        {isLoading ? <Spinner size={16} /> : (
          <div className="rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface)] overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-[var(--color-muted)] border-b border-[var(--color-border)]">
                  <th className="px-2 py-2"></th>
                  <th className="text-left px-3 py-2">Rep</th>
                  <th className="text-left px-3 py-2">Builder</th>
                  <th className="text-left px-3 py-2">Description</th>
                  <th className="text-left px-3 py-2">Source</th>
                  <th className="text-left px-3 py-2">Status</th>
                  <th className="text-right px-3 py-2">Amount</th>
                  <th className="text-left px-3 py-2">Earned</th>
                  <th className="text-left px-3 py-2">Paid</th>
                  <th className="text-left px-3 py-2">Ref</th>
                </tr>
              </thead>
              <tbody>
                {(rows ?? []).map(r => (
                  <tr key={r.id}
                      data-testid={r.needs_review ? 'commission-needs-review' : undefined}
                      className={`border-b border-[var(--color-border)] last:border-0 ${r.conflict ? 'bg-[var(--color-danger)]/5' : r.needs_review ? 'bg-[#FCEFD3]/60' : ''}`}>
                    <td className="px-2 py-1.5">
                      <input type="checkbox"
                        checked={selected.has(r.id)}
                        onChange={() => toggle(r.id)}
                        disabled={r.status === 'paid' || r.status === 'void'}
                        title={r.status === 'void' ? 'Void commissions cannot be paid' : undefined} />
                    </td>
                    <td className="px-3 py-1.5">
                      <select
                        value={r.profile_id ?? UNASSIGNED_VALUE}
                        onChange={e => reassign.mutate({ row: r, next: e.target.value === UNASSIGNED_VALUE ? null : e.target.value })}
                        disabled={reassign.isPending}
                        className="border border-[var(--color-border)] rounded px-1 py-0.5 text-xs max-w-[180px]"
                      >
                        <option value={UNASSIGNED_VALUE}>Unassigned</option>
                        {(reps ?? []).map(rep => <option key={rep.id} value={rep.id}>{repLabel(rep)}</option>)}
                        {/* Show the current rep as a fallback option
                            when they've been deactivated — otherwise
                            the <select> would silently blank them. */}
                        {r.profile_id && !repById.has(r.profile_id) && (
                          <option value={r.profile_id}>{r.rep?.full_name ?? 'Deactivated rep'} (inactive)</option>
                        )}
                      </select>
                    </td>
                    <td className="px-3 py-1.5">{r.builder?.name ?? '—'}</td>
                    <td className="px-3 py-1.5">
                      {r.quote_id ? <Link to={`/ops/quotes/${r.quote_id}`} className="text-[var(--color-accent)] hover:underline">{describeRow(r)}</Link> : describeRow(r)}
                      {r.conflict && <span className="ml-2 text-xs text-[var(--color-danger)]">(conflict)</span>}
                      {r.needs_review && <span className="ml-2 text-xs text-[#9C6B00]" title="rep_email didn't resolve to an HH profile — reassign">needs review</span>}
                    </td>
                    <td className="px-3 py-1.5">
                      <span
                        className="inline-block px-1.5 py-0.5 text-[10px] uppercase tracking-wide rounded"
                        style={{ backgroundColor: sourceBadgeBg(r.source) }}
                      >
                        {commissionSourceLabel(r.source)}
                      </span>
                    </td>
                    <td className="px-3 py-1.5 text-xs uppercase tracking-wide">{r.status}</td>
                    <td className="px-3 py-1.5 text-right">${(r.amount_cents / 100).toLocaleString()}</td>
                    <td className="px-3 py-1.5 text-xs text-[var(--color-muted)]">{r.earned_at ? new Date(r.earned_at).toLocaleDateString() : '—'}</td>
                    <td className="px-3 py-1.5 text-xs text-[var(--color-muted)]">{r.paid_at ? new Date(r.paid_at).toLocaleDateString() : '—'}</td>
                    <td className="px-3 py-1.5 text-xs text-[var(--color-muted)]">{r.paid_reference ?? '—'}</td>
                  </tr>
                ))}
                {(rows ?? []).length === 0 && (
                  <tr><td colSpan={10} className="p-6 text-sm text-center text-[var(--color-muted)]">No commissions match these filters.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
