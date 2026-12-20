-- ============================================================================
--  ShiftSupport — Migration 0021
--  Admin Signup Notification Email Workflows:
--    - admin_worker_signup_notification
--    - admin_retailer_signup_notification
--
--  WHY
--    Migration 0016 constrained `public.email_workflow_deliveries` to only
--    worker/retailer welcome and reminder emails. This additive migration
--    extends those check constraints and partial unique indexes so per-recipient
--    admin signup notifications use the same atomic idempotency ledger and
--    appear automatically in Super Admin Communications History.
--
--  SAFETY NOTES
--    * ADDITIVE & IDEMPOTENT. No existing rows, welcome workflows, reminder
--      schedules, triggers, invoices, shifts, or user accounts are modified.
--    * Existing constraints are replaced atomically inside one transaction with
--      strict supersets of the previously allowed values.
--    * Reversible: rollback statements are documented at the bottom.
-- ============================================================================

begin;

alter table public.email_workflow_deliveries
  drop constraint if exists email_workflow_deliveries_type_check;

alter table public.email_workflow_deliveries
  add constraint email_workflow_deliveries_type_check
  check (
    email_type in (
      'worker_welcome',
      'retailer_welcome',
      'retailer_shift_reminder',
      'admin_worker_signup_notification',
      'admin_retailer_signup_notification'
    )
  );

alter table public.email_workflow_deliveries
  drop constraint if exists email_workflow_deliveries_role_check;

alter table public.email_workflow_deliveries
  add constraint email_workflow_deliveries_role_check
  check (recipient_role in ('worker', 'retailer', 'admin'));

alter table public.email_workflow_deliveries
  drop constraint if exists email_workflow_deliveries_role_match_check;

alter table public.email_workflow_deliveries
  add constraint email_workflow_deliveries_role_match_check
  check (
    (email_type = 'worker_welcome' and recipient_role = 'worker')
    or (email_type in ('retailer_welcome', 'retailer_shift_reminder') and recipient_role = 'retailer')
    or (email_type in ('admin_worker_signup_notification', 'admin_retailer_signup_notification') and recipient_role = 'admin')
  );

-- At-most-once guard per (new user, admin recipient) for Worker signup notifications.
create unique index if not exists email_workflow_deliveries_admin_worker_signup_sent_idx
  on public.email_workflow_deliveries (user_id, lower(recipient_email))
  where email_type = 'admin_worker_signup_notification'
    and status = 'sent'
    and user_id is not null;

-- At-most-once guard per (new user, admin recipient) for Retailer signup notifications.
create unique index if not exists email_workflow_deliveries_admin_retailer_signup_sent_idx
  on public.email_workflow_deliveries (user_id, lower(recipient_email))
  where email_type = 'admin_retailer_signup_notification'
    and status = 'sent'
    and user_id is not null;

commit;

notify pgrst, 'reload schema';

-- ============================================================================
-- ROLLBACK (only if this migration ever needs to be reverted)
-- ============================================================================
--
-- drop index if exists public.email_workflow_deliveries_admin_worker_signup_sent_idx;
-- drop index if exists public.email_workflow_deliveries_admin_retailer_signup_sent_idx;
-- (Note: restoring the narrower CHECK constraints requires removing or archiving
--  any rows with email_type in ('admin_worker_signup_notification', 'admin_retailer_signup_notification').)
