-- Phase 9f — resale_commission.earned event support.
--
-- ECD Connect now reports resale-brokered commissions to HH via a new
-- webhook event. These rows live in the same commissions table as the
-- quote-based ones but have source='resale' and no linked quote.
--
-- Two schema changes:
--   1. Extend the commissions.source CHECK to accept 'resale'.
--   2. Add commissions.needs_review — the webhook sets this true when
--      rep_email can't be resolved to an HH profile, so /ops/commissions
--      can highlight the row for an operator to reassign.

alter table commissions
  drop constraint if exists commissions_source_check;
alter table commissions
  add constraint commissions_source_check
  check (source in ('native', 'builder', 'resale'));

alter table commissions
  add column if not exists needs_review boolean not null default false;
