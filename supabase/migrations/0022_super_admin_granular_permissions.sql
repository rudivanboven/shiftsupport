-- ============================================================================
--  ShiftSupport — Migration 0022
--  Granular Super Admin Permissions (Payroll, Invoices, Finance, Admin Access)
--
--  WHY
--    Previously, every active row in `public.super_admins` had identical access
--    to Payroll/ADP, Retailer Invoices, Historical Payments, and all admin RLS
--    policies, with only `grant_super_admin()` / `revoke_super_admin()` gated
--    on `is_primary_super_admin()`.
--
--    The client requested restricting secondary Super Admin
--    `jayla.moreno@shiftsupport.net` so she cannot access Payroll/ADP,
--    Retailer Invoices, Historical Payments, or Super Admin management, while
--    preserving her active Super Admin access to Workers, Retailers, Shifts,
--    Applications, Communications, and Analytics.
--
--  WHAT THIS MIGRATION DOES
--    1. Adds explicit fail-closed permission columns to `public.super_admins`:
--         - `can_access_payroll`  (boolean, default false)
--         - `can_access_invoices` (boolean, default false)
--         - `can_access_finance`  (boolean, default false)
--         - `can_manage_admins`   (boolean, default false)
--       with a structural CHECK constraint ensuring ONLY `is_primary = true`
--       can hold `can_manage_admins = true`.
--    2. Sets Primary Super Admin (`is_primary = true`) to full access and sets
--       secondary Super Admins (including `jayla.moreno@shiftsupport.net`) to
--       restricted access (`false` for payroll, invoices, finance, admin mgmt).
--    3. Adds SECURITY DEFINER database helpers:
--         - `public.can_access_payroll()`
--         - `public.can_access_invoices()`
--         - `public.can_access_finance()`
--         - `public.can_manage_super_admins()`
--    4. Tightens RLS policies on:
--         - `public.super_admins` (secondary admins can only read their own row)
--         - `public.admin_audit_log` (filters restricted areas by capability)
--         - `public.retailer_invoices` & `public.retailer_invoice_email_logs`
--         - `public.worker_payroll_identities`
--         - `public.shift_time_entries` (preserves store & worker access)
--    5. Tightens SECURITY DEFINER RPCs:
--         - `submit_shift_hours` (admin branch requires `can_access_payroll()`)
--         - `review_shift_hours` (requires `can_access_payroll()`)
--         - `set_payroll_status` (requires `can_access_payroll()`)
--         - `set_worker_payroll_identity` (requires `can_access_payroll()`)
--         - `admin_log_action` (preserves `shift.*`, gates `payroll.*`, `export.payroll*` & `export.retailer_invoice*`)
--         - `grant_super_admin` (defaults new secondary admins to restricted)
--         - Adds Primary-only `update_super_admin_permissions()` RPC (audited).
--
--  SAFETY NOTES
--    * ADDITIVE & IDEMPOTENT. No existing payroll, invoice, shift, worker,
--      retailer, audit, or Super Admin records are deleted or deactivated.
--    * Primary Super Admin retains full unrestricted access.
--    * Reversible: rollback notes are included at the bottom of this file.
-- ============================================================================

begin;

-- ============================================================================
-- 1. GRANULAR PERMISSION COLUMNS ON `public.super_admins`
-- ============================================================================

alter table public.super_admins
  add column if not exists can_access_payroll  boolean not null default false,
  add column if not exists can_access_invoices boolean not null default false,
  add column if not exists can_access_finance  boolean not null default false,
  add column if not exists can_manage_admins   boolean not null default false;

-- Structural invariant: ONLY the Primary Super Admin can manage Super Admins.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'super_admins_manage_admins_primary_only'
      and conrelid = 'public.super_admins'::regclass
  ) then
    alter table public.super_admins
      add constraint super_admins_manage_admins_primary_only
      check (not can_manage_admins or is_primary);
  end if;
end $$;

-- Ensure Primary Super Admin retains full access.
update public.super_admins
   set can_access_payroll  = true,
       can_access_invoices = true,
       can_access_finance  = true,
       can_manage_admins   = true,
       updated_at          = now()
 where is_primary = true;

-- Ensure secondary Super Admin Jayla Moreno has Payroll, Invoices, Finance,
-- and Admin Management explicitly disabled while staying active.
update public.super_admins
   set can_access_payroll  = false,
       can_access_invoices = false,
       can_access_finance  = false,
       can_manage_admins   = false,
       updated_at          = now()
 where is_primary = false
   and lower(coalesce(email, '')) = lower('jayla.moreno@shiftsupport.net');

-- Record an immutable audit entry for the permission update on Jayla's account.
insert into public.admin_audit_log (
  actor_user_id, actor_email, action, target_type, target_id, metadata
)
select
  (select sa_p.user_id from public.super_admins sa_p where sa_p.is_primary and sa_p.status = 'active' limit 1),
  coalesce(
    (select sa_p.email from public.super_admins sa_p where sa_p.is_primary and sa_p.status = 'active' limit 1),
    'migration-0022'
  ),
  'access.super_admin_permissions_updated',
  'user',
  sa.user_id::text,
  jsonb_build_object(
    'email', sa.email,
    'can_access_payroll', false,
    'can_access_invoices', false,
    'can_access_finance', false,
    'can_manage_admins', false,
    'migration', '0022_super_admin_granular_permissions'
  )
from public.super_admins sa
where sa.is_primary = false
  and lower(coalesce(sa.email, '')) = lower('jayla.moreno@shiftsupport.net')
  and not exists (
    select 1 from public.admin_audit_log a
    where a.action = 'access.super_admin_permissions_updated'
      and a.target_id = sa.user_id::text
      and a.metadata->>'migration' = '0022_super_admin_granular_permissions'
  );

-- ============================================================================
-- 2. SECURITY DEFINER PERMISSION HELPER FUNCTIONS
-- ============================================================================

create or replace function public.can_access_payroll()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.super_admins sa
    where sa.user_id = auth.uid()
      and sa.status = 'active'
      and (sa.is_primary or sa.can_access_payroll)
  );
$$;

create or replace function public.can_access_invoices()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.super_admins sa
    where sa.user_id = auth.uid()
      and sa.status = 'active'
      and (sa.is_primary or sa.can_access_invoices)
  );
$$;

create or replace function public.can_access_finance()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.super_admins sa
    where sa.user_id = auth.uid()
      and sa.status = 'active'
      and (sa.is_primary or sa.can_access_finance)
  );
$$;

create or replace function public.can_manage_super_admins()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.is_primary_super_admin();
$$;

revoke all on function public.can_access_payroll() from public, anon;
revoke all on function public.can_access_invoices() from public, anon;
revoke all on function public.can_access_finance() from public, anon;
revoke all on function public.can_manage_super_admins() from public, anon;
grant execute on function public.can_access_payroll() to authenticated;
grant execute on function public.can_access_invoices() to authenticated;
grant execute on function public.can_access_finance() to authenticated;
grant execute on function public.can_manage_super_admins() to authenticated;

-- ============================================================================
-- 3. TIGHTEN ROW LEVEL SECURITY POLICIES
-- ============================================================================

-- 3a. `public.super_admins`: Primary Super Admin sees all rows; secondary
--     Super Admins can only read their own row (required for session lookup)
--     and cannot enumerate other Super Admins via direct PostgREST queries.
drop policy if exists super_admins_select_admins on public.super_admins;
create policy super_admins_select_admins on public.super_admins
  for select to authenticated
  using (
    public.is_primary_super_admin()
    or (public.is_super_admin() and user_id = auth.uid())
  );

-- 3b. `public.admin_audit_log`: filter out restricted categories for secondary
--     Super Admins who do not hold those capabilities.
drop policy if exists admin_audit_log_select_admins on public.admin_audit_log;
create policy admin_audit_log_select_admins on public.admin_audit_log
  for select to authenticated
  using (
    public.is_primary_super_admin()
    or (
      public.is_super_admin()
      and action not like 'access.%'
      and (public.can_access_payroll() or (action not like 'payroll.%' and action not like 'export.payroll%'))
      and (public.can_access_invoices() or action not like 'export.retailer_invoice%')
      and (public.can_access_invoices() or public.can_access_payroll() or action not like 'export.%')
    )
  );

-- 3c. `public.admin_communications`: hide retailer invoice email logs from
--     secondary Super Admins who do not hold `can_access_invoices()`.
drop policy if exists admin_communications_select_admins on public.admin_communications;
create policy admin_communications_select_admins on public.admin_communications
  for select to authenticated
  using (
    public.is_primary_super_admin()
    or (
      public.is_super_admin()
      and (
        public.can_access_invoices()
        or coalesce(subject, '') not ilike '%ShiftSupport Invoice%'
      )
    )
  );

-- 3d. `public.worker_payroll_identities`: Payroll permission required.
drop policy if exists worker_payroll_identities_select_admins on public.worker_payroll_identities;
create policy worker_payroll_identities_select_admins on public.worker_payroll_identities
  for select to authenticated
  using (public.can_access_payroll());

-- 3e. `public.shift_time_entries`: Payroll permission for admins; existing
--     store-member and hired-worker SELECT access is completely preserved.
drop policy if exists shift_time_entries_select on public.shift_time_entries;
create policy shift_time_entries_select on public.shift_time_entries
  for select to authenticated
  using (
    public.can_access_payroll()
    or public.is_shift_store_member(shift_id)
    or worker_id = public.current_worker_id()
  );

-- 3f. `public.retailer_invoices` & `public.retailer_invoice_email_logs`:
--     Invoices permission required.
do $$
begin
  if exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'retailer_invoices'
  ) then
    drop policy if exists retailer_invoices_select_super_admin on public.retailer_invoices;
    create policy retailer_invoices_select_super_admin on public.retailer_invoices
      for select to authenticated
      using (public.can_access_invoices());
  end if;

  if exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'retailer_invoice_email_logs'
  ) then
    drop policy if exists retailer_invoice_email_logs_select_super_admin on public.retailer_invoice_email_logs;
    create policy retailer_invoice_email_logs_select_super_admin on public.retailer_invoice_email_logs
      for select to authenticated
      using (public.can_access_invoices());
  end if;
end $$;

-- ============================================================================
-- 4. TIGHTEN SECURITY DEFINER RPCs
-- ============================================================================

-- 4a. `submit_shift_hours`: admin callers must hold `can_access_payroll()`.
--     Store members keep their exact existing `is_shift_store_member()` path.
create or replace function public.submit_shift_hours(
  p_shift_id      uuid,
  p_actual_start  timestamp,
  p_actual_end    timestamp,
  p_break_minutes integer default 0,
  p_note          text default null
)
returns public.shift_time_entries
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid      uuid := auth.uid();
  v_is_admin boolean := public.can_access_payroll();
  v_is_store boolean := public.is_shift_store_member(p_shift_id);
  v_shift    public.shifts;
  v_hours    numeric;
  v_break    integer := coalesce(p_break_minutes, 0);
  v_entry    public.shift_time_entries;
  v_previous_hours numeric;
begin
  if v_uid is null or not (v_is_admin or v_is_store) then
    raise exception 'Not authorised to record hours for this shift.' using errcode = '42501';
  end if;

  select * into v_shift from public.shifts where id = p_shift_id for update;
  if not found then
    raise exception 'That shift no longer exists.' using errcode = 'P0002';
  end if;
  if v_shift.accepted_by is null then
    raise exception 'Nobody was hired for this shift.' using errcode = 'P0001';
  end if;
  if v_shift.status = 'cancelled' then
    raise exception 'A cancelled shift has no hours to record.' using errcode = 'P0001';
  end if;
  if v_shift.start_time > public.operations_now() then
    raise exception 'This shift has not started yet.' using errcode = 'P0001';
  end if;

  if p_actual_start is null or p_actual_end is null or p_actual_end <= p_actual_start then
    raise exception 'Enter a valid actual start and end time.' using errcode = '22023';
  end if;
  if v_break < 0 or v_break > 720 then
    raise exception 'Break minutes must be between 0 and 720.' using errcode = '22023';
  end if;

  v_hours := round(((extract(epoch from (p_actual_end - p_actual_start)) / 60.0 - v_break) / 60.0)::numeric, 2);
  if v_hours <= 0 or v_hours > 24 then
    raise exception 'Worked hours must be more than 0 and at most 24.' using errcode = '22023';
  end if;

  select * into v_entry from public.shift_time_entries where shift_id = p_shift_id for update;

  if found then
    v_previous_hours := v_entry.reported_hours;

    if v_entry.payroll_status in ('exported', 'submitted', 'processed') then
      raise exception 'These hours have already gone to payroll and cannot be changed here.' using errcode = 'P0001';
    end if;

    if v_entry.approval_status = 'approved' and not v_is_admin then
      raise exception 'These hours have already been approved for payroll. Contact ShiftSupport operations to change them.'
        using errcode = '42501';
    end if;
  end if;

  insert into public.shift_time_entries (
    shift_id, worker_id, actual_start_time, actual_end_time, break_minutes,
    reported_hours, hours_source, submitted_by, submitted_at, submission_note,
    approval_status, approved_hours, approved_by, approved_at, approval_note,
    worker_hourly_rate, payroll_status, updated_at
  ) values (
    p_shift_id, v_shift.accepted_by, p_actual_start, p_actual_end, v_break,
    v_hours, case when v_is_store and not v_is_admin then 'retailer' else 'admin' end,
    v_uid, now(), nullif(btrim(coalesce(p_note, '')), ''),
    'submitted', null, null, null, null,
    public.worker_gross_hourly_rate(), 'not_ready', now()
  )
  on conflict (shift_id) do update
     set worker_id         = excluded.worker_id,
         actual_start_time = excluded.actual_start_time,
         actual_end_time   = excluded.actual_end_time,
         break_minutes     = excluded.break_minutes,
         reported_hours    = excluded.reported_hours,
         hours_source      = excluded.hours_source,
         submitted_by      = excluded.submitted_by,
         submitted_at      = excluded.submitted_at,
         submission_note   = excluded.submission_note,
         approval_status   = 'submitted',
         approved_hours    = null,
         approved_by       = null,
         approved_at       = null,
         approval_note     = null,
         payroll_status    = 'not_ready',
         payroll_error     = null,
         updated_at        = now()
  returning * into v_entry;

  perform public._admin_audit(
    'payroll.hours_recorded', 'shift', p_shift_id::text,
    jsonb_build_object('reported_hours', v_hours, 'break_minutes', v_break,
                       'actual_start', p_actual_start, 'actual_end', p_actual_end,
                       'scheduled_hours', v_shift.duration,
                       'source', case when v_is_admin then 'admin' else 'retailer' end,
                       'replaced_previous', v_previous_hours is not null,
                       'previous_hours', v_previous_hours)
  );

  return v_entry;
end;
$$;

-- 4b. `review_shift_hours`: requires `can_access_payroll()`.
create or replace function public.review_shift_hours(
  p_shift_id       uuid,
  p_decision       text,
  p_approved_hours numeric default null,
  p_note           text default null
)
returns public.shift_time_entries
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid   uuid := auth.uid();
  v_shift public.shifts;
  v_entry public.shift_time_entries;
  v_hours numeric;
begin
  if v_uid is null or not public.can_access_payroll() then
    raise exception 'Not authorised to review payroll hours.' using errcode = '42501';
  end if;

  if p_decision not in ('approve', 'reject') then
    raise exception 'Unknown decision.' using errcode = '22023';
  end if;

  select * into v_shift from public.shifts where id = p_shift_id for update;
  if not found then
    raise exception 'That shift no longer exists.' using errcode = 'P0002';
  end if;

  select * into v_entry from public.shift_time_entries where shift_id = p_shift_id for update;
  if not found then
    raise exception 'No hours have been recorded for this shift yet.' using errcode = 'P0002';
  end if;

  if v_entry.payroll_status in ('exported', 'submitted', 'processed') then
    raise exception 'These hours have already gone to payroll and cannot be changed here.' using errcode = 'P0001';
  end if;

  if p_decision = 'reject' then
    update public.shift_time_entries
       set approval_status = 'rejected', approved_hours = null, approved_by = v_uid,
           approved_at = null, approval_note = nullif(btrim(coalesce(p_note, '')), ''),
           payroll_status = 'not_ready', updated_at = now()
     where id = v_entry.id
     returning * into v_entry;

    perform public._admin_audit('payroll.hours_rejected', 'shift', p_shift_id::text,
      jsonb_build_object('reported_hours', v_entry.reported_hours, 'note', v_entry.approval_note));
    return v_entry;
  end if;

  if v_shift.status <> 'completed' then
    raise exception 'The store has not marked this shift completed yet.' using errcode = 'P0001';
  end if;

  if v_shift.accepted_by is distinct from v_entry.worker_id then
    raise exception 'The hired worker has changed since these hours were recorded. Re-record them before approving.'
      using errcode = 'P0001';
  end if;

  v_hours := round(coalesce(p_approved_hours, v_entry.reported_hours)::numeric, 2);
  if v_hours is null or v_hours <= 0 or v_hours > 24 then
    raise exception 'Approved hours must be more than 0 and at most 24.' using errcode = '22023';
  end if;

  update public.shift_time_entries
     set approval_status = 'approved', approved_hours = v_hours, approved_by = v_uid,
         approved_at = now(), approval_note = nullif(btrim(coalesce(p_note, '')), ''),
         payroll_status = 'ready', payroll_error = null, updated_at = now()
   where id = v_entry.id
   returning * into v_entry;

  perform public._admin_audit('payroll.hours_approved', 'shift', p_shift_id::text,
    jsonb_build_object('approved_hours', v_hours, 'reported_hours', v_entry.reported_hours,
                       'scheduled_hours', v_shift.duration,
                       'adjusted', v_hours is distinct from v_entry.reported_hours,
                       'note', v_entry.approval_note));
  return v_entry;
end;
$$;

-- 4c. `set_payroll_status`: requires `can_access_payroll()`.
create or replace function public.set_payroll_status(
  p_shift_ids    uuid[],
  p_status       text,
  p_provider     text default null,
  p_batch_id     text default null,
  p_external_ref text default null,
  p_error        text default null
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if auth.uid() is null or not public.can_access_payroll() then
    raise exception 'Not authorised to change payroll status.' using errcode = '42501';
  end if;

  if p_status not in ('ready', 'exported', 'submitted', 'processed', 'error') then
    raise exception 'Unknown payroll status.' using errcode = '22023';
  end if;

  if coalesce(array_length(p_shift_ids, 1), 0) = 0 or array_length(p_shift_ids, 1) > 1000 then
    raise exception 'Choose between 1 and 1000 shifts.' using errcode = '22023';
  end if;

  update public.shift_time_entries e
     set payroll_status       = p_status,
         payroll_provider     = coalesce(left(p_provider, 60), e.payroll_provider),
         payroll_batch_id     = coalesce(left(p_batch_id, 100), e.payroll_batch_id),
         payroll_external_ref = coalesce(left(p_external_ref, 200), e.payroll_external_ref),
         payroll_error        = case when p_status = 'error' then left(p_error, 500) else null end,
         payroll_exported_at  = case when p_status = 'exported' then now() else e.payroll_exported_at end,
         payroll_submitted_at = case when p_status = 'submitted' then now() else e.payroll_submitted_at end,
         payroll_processed_at = case when p_status = 'processed' then now() else e.payroll_processed_at end,
         updated_at           = now()
   where e.shift_id = any(p_shift_ids)
     and e.approval_status = 'approved'
     and (
          (p_status = 'exported'  and e.payroll_status in ('ready', 'exported', 'error'))
       or (p_status = 'submitted' and e.payroll_status in ('ready', 'exported', 'error'))
       or (p_status = 'processed' and e.payroll_status in ('exported', 'submitted'))
       or (p_status = 'error'     and e.payroll_status in ('ready', 'exported', 'submitted', 'processed'))
       or (p_status = 'ready'     and e.payroll_status in ('exported', 'error'))
     );

  get diagnostics v_count = row_count;

  perform public._admin_audit('payroll.status_' || p_status, 'shift_batch', left(p_batch_id, 200),
    jsonb_build_object('requested', array_length(p_shift_ids, 1), 'updated', v_count,
                       'provider', p_provider, 'shift_ids', to_jsonb(p_shift_ids)));

  return v_count;
end;
$$;

-- 4d. `set_worker_payroll_identity`: requires `can_access_payroll()`.
create or replace function public.set_worker_payroll_identity(
  p_worker_id            uuid,
  p_external_employee_id text,
  p_provider             text default 'adp'
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ref text := nullif(btrim(coalesce(p_external_employee_id, '')), '');
begin
  if auth.uid() is null or not public.can_access_payroll() then
    raise exception 'Not authorised to manage payroll identities.' using errcode = '42501';
  end if;
  if p_provider is null or p_provider !~ '^[a-z_]{2,30}$' then
    raise exception 'Invalid payroll provider.' using errcode = '22023';
  end if;
  if v_ref is not null and v_ref !~ '^[A-Za-z0-9._-]{1,64}$' then
    raise exception 'Employee id may only contain letters, digits, dot, dash and underscore.' using errcode = '22023';
  end if;
  if not exists (select 1 from public.workers where id = p_worker_id) then
    raise exception 'Worker not found.' using errcode = 'P0002';
  end if;

  if v_ref is null then
    delete from public.worker_payroll_identities where worker_id = p_worker_id and provider = p_provider;
  else
    insert into public.worker_payroll_identities (worker_id, provider, external_employee_id, updated_by, updated_at)
    values (p_worker_id, p_provider, v_ref, auth.uid(), now())
    on conflict (worker_id, provider) do update
       set external_employee_id = excluded.external_employee_id,
           updated_by = excluded.updated_by, updated_at = now();
  end if;

  perform public._admin_audit('payroll.employee_id_set', 'worker', p_worker_id::text,
    jsonb_build_object('provider', p_provider, 'cleared', v_ref is null));
end;
$$;

-- 4e. `admin_log_action`: preserve migration 0019 `shift.*` prefix and gate
--     `payroll.*`, `export.payroll*`, and `export.retailer_invoice*` by capability.
create or replace function public.admin_log_action(
  p_action      text,
  p_target_type text default null,
  p_target_id   text default null,
  p_metadata    jsonb default '{}'::jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_super_admin() then
    raise exception 'Not authorised.' using errcode = '42501';
  end if;

  if p_action is null
     or p_action !~ '^(email|communication|payroll|export|view|note|shift)\.[a-z_.]{1,60}$' then
    raise exception 'Invalid audit action.' using errcode = '22023';
  end if;

  if (p_action like 'payroll.%' or p_action like 'export.payroll%')
     and not public.can_access_payroll() then
    raise exception 'Not authorised.' using errcode = '42501';
  end if;

  if p_action like 'export.retailer_invoice%' and not public.can_access_invoices() then
    raise exception 'Not authorised.' using errcode = '42501';
  end if;

  if length(coalesce(p_metadata, '{}'::jsonb)::text) > 4000 then
    raise exception 'Audit metadata is too large.' using errcode = '22023';
  end if;

  return public._admin_audit(p_action, p_target_type, left(p_target_id, 200), p_metadata);
end;
$$;

-- 4f. `grant_super_admin`: Primary Super Admin only; newly granted secondary
--     Super Admins default to restricted permissions (`false, false, false, false`).
create or replace function public.grant_super_admin(
  p_email text,
  p_note  text default null
)
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller   uuid := auth.uid();
  v_target   auth.users;
  v_name     text;
  v_existing public.super_admins;
  v_regrant  boolean := false;
begin
  if v_caller is null or not public.is_primary_super_admin() then
    raise exception 'Only the primary Super Admin can grant access.' using errcode = '42501';
  end if;

  if nullif(btrim(coalesce(p_email, '')), '') is null then
    raise exception 'Enter the email address of the operations account.' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('public.super_admins'));

  select * into v_target
    from auth.users u
   where lower(u.email) = lower(btrim(coalesce(p_email, '')))
   limit 1;

  if not found then
    raise exception 'No account exists with that email. Create the login first (Supabase → Authentication → Add user).'
      using errcode = 'P0002';
  end if;

  if v_target.id = v_caller then
    raise exception 'You cannot change your own access.' using errcode = '42501';
  end if;

  if exists (select 1 from public.workers w where w.auth_user_id = v_target.id)
     or exists (select 1 from public.store_users su where su.auth_user_id = v_target.id) then
    raise exception 'That email belongs to a worker or retailer account. Use a dedicated operations login for Super Admin access.'
      using errcode = 'P0001';
  end if;

  if v_target.email_confirmed_at is null then
    raise exception 'That account has not confirmed its email address yet.' using errcode = 'P0001';
  end if;

  select p.full_name into v_name from public.profiles p where p.id = v_target.id;

  select * into v_existing from public.super_admins where user_id = v_target.id for update;

  if found then
    if v_existing.status = 'active' then
      raise exception 'That account already has Super Admin access.' using errcode = 'P0001';
    end if;
    v_regrant := true;
  end if;

  insert into public.super_admins (
    user_id, email, full_name, is_primary, status,
    can_access_payroll, can_access_invoices, can_access_finance, can_manage_admins,
    granted_by, granted_at, revoked_by, revoked_at, note, updated_at
  )
  values (
    v_target.id, v_target.email, coalesce(v_name, v_target.raw_user_meta_data->>'full_name'),
    false, 'active',
    false, false, false, false,
    v_caller, now(), null, null, nullif(btrim(coalesce(p_note, '')), ''), now()
  )
  on conflict (user_id) do update
     set status              = 'active',
         email               = excluded.email,
         full_name           = coalesce(excluded.full_name, public.super_admins.full_name),
         can_access_payroll  = false,
         can_access_invoices = false,
         can_access_finance  = false,
         can_manage_admins   = false,
         granted_by          = excluded.granted_by,
         granted_at          = excluded.granted_at,
         revoked_by          = null,
         revoked_at          = null,
         note                = excluded.note,
         updated_at          = now();

  perform public._admin_audit(
    'access.super_admin_granted', 'user', v_target.id::text,
    jsonb_build_object(
      'email', v_target.email,
      'regrant', v_regrant,
      'can_access_payroll', false,
      'can_access_invoices', false,
      'can_access_finance', false,
      'can_manage_admins', false
    )
  );

  return json_build_object('ok', true, 'user_id', v_target.id, 'email', v_target.email);
end;
$$;

-- 4g. `update_super_admin_permissions`: Primary Super Admin ONLY.
--     Allows the Primary Super Admin to adjust a secondary Super Admin's
--     payroll/invoice/finance capabilities while never permitting
--     `can_manage_admins` on any non-primary account.
create or replace function public.update_super_admin_permissions(
  p_user_id             uuid,
  p_can_access_payroll  boolean,
  p_can_access_invoices boolean,
  p_can_access_finance  boolean
)
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller uuid := auth.uid();
  v_row    public.super_admins;
begin
  if v_caller is null or not public.is_primary_super_admin() then
    raise exception 'Only the primary Super Admin can change permissions.' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtext('public.super_admins'));

  if p_user_id = v_caller then
    raise exception 'You cannot change your own permissions.' using errcode = '42501';
  end if;

  select * into v_row from public.super_admins where user_id = p_user_id for update;
  if not found or v_row.status <> 'active' then
    raise exception 'That account does not have active Super Admin access.' using errcode = 'P0002';
  end if;

  if v_row.is_primary then
    raise exception 'The primary Super Admin permissions cannot be restricted.' using errcode = 'P0001';
  end if;

  update public.super_admins
     set can_access_payroll  = coalesce(p_can_access_payroll, false),
         can_access_invoices = coalesce(p_can_access_invoices, false),
         can_access_finance  = coalesce(p_can_access_finance, false),
         can_manage_admins   = false,
         updated_at          = now()
   where user_id = p_user_id;

  perform public._admin_audit(
    'access.super_admin_permissions_updated', 'user', p_user_id::text,
    jsonb_build_object(
      'email', v_row.email,
      'can_access_payroll', coalesce(p_can_access_payroll, false),
      'can_access_invoices', coalesce(p_can_access_invoices, false),
      'can_access_finance', coalesce(p_can_access_finance, false),
      'can_manage_admins', false
    )
  );

  return json_build_object(
    'ok', true,
    'user_id', p_user_id,
    'can_access_payroll', coalesce(p_can_access_payroll, false),
    'can_access_invoices', coalesce(p_can_access_invoices, false),
    'can_access_finance', coalesce(p_can_access_finance, false),
    'can_manage_admins', false
  );
end;
$$;

revoke all on function public.submit_shift_hours(uuid, timestamp, timestamp, integer, text) from public, anon;
revoke all on function public.review_shift_hours(uuid, text, numeric, text) from public, anon;
revoke all on function public.set_payroll_status(uuid[], text, text, text, text, text) from public, anon;
revoke all on function public.set_worker_payroll_identity(uuid, text, text) from public, anon;
revoke all on function public.admin_log_action(text, text, text, jsonb) from public, anon;
revoke all on function public.grant_super_admin(text, text) from public, anon;
revoke all on function public.update_super_admin_permissions(uuid, boolean, boolean, boolean) from public, anon;

grant execute on function public.submit_shift_hours(uuid, timestamp, timestamp, integer, text) to authenticated;
grant execute on function public.review_shift_hours(uuid, text, numeric, text) to authenticated;
grant execute on function public.set_payroll_status(uuid[], text, text, text, text, text) to authenticated;
grant execute on function public.set_worker_payroll_identity(uuid, text, text) to authenticated;
grant execute on function public.admin_log_action(text, text, text, jsonb) to authenticated;
grant execute on function public.grant_super_admin(text, text) to authenticated;
grant execute on function public.update_super_admin_permissions(uuid, boolean, boolean, boolean) to authenticated;

commit;

notify pgrst, 'reload schema';

-- ============================================================================
-- ROLLBACK (only if this migration ever needs to be reverted)
-- ============================================================================
--
-- drop function if exists public.update_super_admin_permissions(uuid, boolean, boolean, boolean);
-- (Restore migration 0010/0011/0018 policies & RPCs using `public.is_super_admin()`.)
-- alter table public.super_admins drop constraint if exists super_admins_manage_admins_primary_only;
-- alter table public.super_admins
--   drop column if exists can_access_payroll,
--   drop column if exists can_access_invoices,
--   drop column if exists can_access_finance,
--   drop column if exists can_manage_admins;
-- drop function if exists public.can_manage_super_admins();
-- drop function if exists public.can_access_finance();
-- drop function if exists public.can_access_invoices();
-- drop function if exists public.can_access_payroll();
