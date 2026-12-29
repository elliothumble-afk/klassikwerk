-- Clears five Supabase advisor ERRORs:
--   • auth_users_exposed via public.staff_profiles
--   • security_definer_view on staff_profiles, rep_commission_totals,
--     builder_terms_public, scheduled_jobs_public
--
-- Strategy:
--   • Add profiles.email so staff_profiles can be rebuilt without
--     joining auth.users.
--   • Recreate staff_profiles, rep_commission_totals, and
--     builder_terms_public as views WITH (security_invoker = true).
--     RLS does the gating; grants limit role surface.
--   • Replace scheduled_jobs_public with a staff-only security-definer
--     function — cron.job is unreadable to the invoker role.

-- ─── profiles.email ──────────────────────────────────────────────
alter table public.profiles
  add column if not exists email text;

-- One-time backfill. Migration runs as postgres, which can read
-- auth.users; the view itself no longer will.
update public.profiles p
   set email = u.email
  from auth.users u
 where u.id = p.user_id
   and p.email is distinct from u.email;

-- New signups: trigger already runs on auth.users INSERT. Extend it
-- to persist email so no one queries auth.users at runtime.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (user_id, role, email)
  values (new.id, 'customer', new.email)
  on conflict (user_id) do update
    set email = coalesce(excluded.email, public.profiles.email);
  return new;
end;
$$;

-- Email changes: keep profile.email in sync with auth.users.
create or replace function public.handle_auth_email_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.email is distinct from old.email then
    update public.profiles set email = new.email where user_id = new.id;
  end if;
  return new;
end;
$$;

drop trigger if exists on_auth_user_email_update on auth.users;
create trigger on_auth_user_email_update
  after update of email on auth.users
  for each row execute function public.handle_auth_email_update();

-- ─── staff_profiles ──────────────────────────────────────────────
-- profiles.role is already staff-gated via the profiles_own_read
-- policy (anon fails auth.uid() match; authenticated non-ops sees
-- only their own row; ops sees all). security_invoker=true is
-- enough here.
drop view if exists public.staff_profiles cascade;

create view public.staff_profiles
  with (security_invoker = true, security_barrier = true)
as
select
  p.id, p.user_id, p.full_name, p.role, p.active,
  p.created_at, p.updated_at, p.email
from public.profiles p;

revoke all on public.staff_profiles from public, anon, authenticated;
grant select on public.staff_profiles to authenticated;

-- ─── commissions RLS: staff/operators only ───────────────────────
-- The previous commissions_rw_all permitted every authenticated
-- user, which let the owner-run rep_commission_totals view bypass a
-- missing staff check. Tighten the base table so the invoker view
-- enforces the intended staff-only read/write.
drop policy if exists commissions_rw_all on public.commissions;

create policy commissions_staff_read on public.commissions
  for select to authenticated
  using (public.auth_is_ops());

create policy commissions_staff_write on public.commissions
  for all to authenticated
  using (public.auth_is_ops())
  with check (public.auth_is_ops());

-- ─── rep_commission_totals ───────────────────────────────────────
drop view if exists public.rep_commission_totals;

create view public.rep_commission_totals
  with (security_invoker = true, security_barrier = true)
as
select
  profile_id, builder_id,
  sum(case when status in ('pending','earned') then amount_cents else 0 end) as forecast_cents,
  sum(case when status = 'paid' then amount_cents else 0 end) as paid_cents,
  sum(case when status = 'void' then amount_cents else 0 end) as void_cents,
  count(*) filter (where status = 'pending') as pending_rows,
  count(*) filter (where status = 'earned')  as earned_rows,
  count(*) filter (where status = 'paid')    as paid_rows,
  count(*) filter (where status = 'void')    as void_rows
from public.commissions c
group by profile_id, builder_id;

revoke all on public.rep_commission_totals from public, anon, authenticated;
grant select on public.rep_commission_totals to authenticated;

-- ─── builder_terms_public ────────────────────────────────────────
-- Switch to invoker. Existing base-table RLS is staff-only
-- (builder_terms_staff_read), so anon would see nothing. Add a
-- narrow select policy for anon scoped to active builders only;
-- the column-level grants from 202611102130 keep hidden cost
-- columns inaccessible even if a client queries the base table
-- directly.
--
-- Deliberately not granting to authenticated here: the invoker
-- view relies on builder_terms_staff_read for staff access, and
-- there are no customer authenticated users today. A future
-- customer-authenticated role would need its own narrow policy
-- plus matching column grants.
drop policy if exists builder_terms_public_read on public.builder_terms;

create policy builder_terms_public_read on public.builder_terms
  for select to anon
  using (
    exists (
      select 1 from public.builders b
       where b.id = builder_terms.builder_id and b.active
    )
  );

drop view if exists public.builder_terms_public;

create view public.builder_terms_public
  with (security_invoker = true, security_barrier = true)
as
select
  bt.builder_id, bt.currency, bt.payment_mode, bt.option_mode,
  bt.reservation_cents, bt.payment_schedule, bt.quote_validity_days,
  bt.quote_intro_copy, bt.brochure_url, bt.lead_time_copy,
  bt.warranty_text, bt.governing_law,
  bt.tax_rate_pct, bt.surtax_pct, bt.surtax_cap_cents, bt.tax_label,
  bt.created_at, bt.updated_at
from public.builder_terms bt
join public.builders b on b.id = bt.builder_id
where b.active;

revoke all on public.builder_terms_public from public, anon, authenticated;
grant select on public.builder_terms_public to anon, authenticated;

-- ─── scheduled_jobs_public ───────────────────────────────────────
-- cron.job / cron.job_run_details isn't readable by the invoker
-- role, so a security_invoker view would just return empty. Give
-- it definer semantics via a function, restricted to staff.
drop view if exists public.scheduled_jobs_public cascade;

create or replace function public.scheduled_jobs_public()
returns table (
  jobname text,
  schedule text,
  active boolean,
  last_run_at timestamptz,
  last_run_status text
)
language sql
stable
security definer
set search_path = public, cron
as $$
  select
    j.jobname,
    j.schedule,
    j.active,
    (select r.start_time
       from cron.job_run_details r
      where r.jobid = j.jobid
      order by r.start_time desc limit 1) as last_run_at,
    (select r.status
       from cron.job_run_details r
      where r.jobid = j.jobid
      order by r.start_time desc limit 1) as last_run_status
  from cron.job j
  where j.jobname = any (array[
    'nightly-sync-builder-catalog',
    'daily-fx-refresh',
    'weekly-connect-backfill'
  ])
    and public.auth_is_ops();
$$;

revoke all on function public.scheduled_jobs_public() from public, anon, authenticated;
grant execute on function public.scheduled_jobs_public() to authenticated;
