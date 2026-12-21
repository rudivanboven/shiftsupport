import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  canViewAuditAction,
  FULL_SUPER_ADMIN_PERMISSIONS,
  hasPermission,
  resolveSuperAdminPermissions,
  RESTRICTED_SECONDARY_PERMISSIONS,
} from "../lib/admin/permissions.ts";

test("1. Primary Super Admin always resolves to full unrestricted permissions", () => {
  // Even if boolean columns are omitted/null/false on a primary row, is_primary wins.
  const primary = resolveSuperAdminPermissions({
    is_primary: true,
    status: "active",
    can_access_payroll: false,
    can_access_invoices: false,
    can_access_finance: false,
    can_manage_admins: false,
  });

  assert.deepEqual(primary, FULL_SUPER_ADMIN_PERMISSIONS);
  assert.equal(hasPermission(primary, "payroll"), true);
  assert.equal(hasPermission(primary, "invoices"), true);
  assert.equal(hasPermission(primary, "finance"), true);
  assert.equal(hasPermission(primary, "manage_admins"), true);
});

test("2. Secondary Super Admin (Jayla) fails closed for Payroll, Invoices, Finance, and Admin Management", () => {
  // Explicit restricted row (post-migration 0022)
  const jayla = resolveSuperAdminPermissions({
    is_primary: false,
    status: "active",
    can_access_payroll: false,
    can_access_invoices: false,
    can_access_finance: false,
    can_manage_admins: false,
  });

  assert.deepEqual(jayla, RESTRICTED_SECONDARY_PERMISSIONS);
  assert.equal(hasPermission(jayla, "payroll"), false);
  assert.equal(hasPermission(jayla, "invoices"), false);
  assert.equal(hasPermission(jayla, "finance"), false);
  assert.equal(hasPermission(jayla, "manage_admins"), false);

  // Pre-migration fallback (missing/undefined columns) must ALSO fail closed
  const preMigrationSecondary = resolveSuperAdminPermissions({
    is_primary: false,
    status: "active",
  });
  assert.deepEqual(preMigrationSecondary, RESTRICTED_SECONDARY_PERMISSIONS);

  // Structural invariant: even if can_manage_admins were somehow true on a non-primary row,
  // secondary Super Admins can NEVER manage Super Admins.
  const tamperedSecondary = resolveSuperAdminPermissions({
    is_primary: false,
    status: "active",
    can_access_payroll: true,
    can_access_invoices: true,
    can_access_finance: true,
    can_manage_admins: true,
  });
  assert.equal(tamperedSecondary.canManageAdmins, false);
  assert.equal(tamperedSecondary.canAccessPayroll, true);
  assert.equal(tamperedSecondary.canAccessInvoices, true);
  assert.equal(tamperedSecondary.canAccessFinance, true);
});

test("3. Revoked or missing Super Admin rows receive zero permissions", () => {
  assert.deepEqual(resolveSuperAdminPermissions(null), RESTRICTED_SECONDARY_PERMISSIONS);
  assert.deepEqual(resolveSuperAdminPermissions(undefined), RESTRICTED_SECONDARY_PERMISSIONS);
  assert.deepEqual(
    resolveSuperAdminPermissions({
      is_primary: true,
      status: "revoked",
      can_access_payroll: true,
      can_access_invoices: true,
      can_access_finance: true,
      can_manage_admins: true,
    }),
    RESTRICTED_SECONDARY_PERMISSIONS,
  );
  assert.equal(hasPermission(null, "payroll"), false);
});

test("4. Audit action visibility filters out Payroll, Invoice, and Admin Access actions for restricted secondary admins", () => {
  const jayla = RESTRICTED_SECONDARY_PERMISSIONS;
  const primary = FULL_SUPER_ADMIN_PERMISSIONS;

  // Permitted operational audit actions stay visible to Jayla
  assert.equal(canViewAuditAction(jayla, "shift.updated"), true);
  assert.equal(canViewAuditAction(jayla, "shift.renewed"), true);
  assert.equal(canViewAuditAction(jayla, "shift.deleted"), true);
  assert.equal(canViewAuditAction(jayla, "communication.email_sent"), true);

  // Restricted audit categories are hidden from Jayla
  assert.equal(canViewAuditAction(jayla, "payroll.hours_approved"), false);
  assert.equal(canViewAuditAction(jayla, "payroll.status_exported"), false);
  assert.equal(canViewAuditAction(jayla, "payroll.employee_id_set"), false);
  assert.equal(canViewAuditAction(jayla, "export.payroll_csv"), false);
  assert.equal(canViewAuditAction(jayla, "export.retailer_invoice_generated"), false);
  assert.equal(canViewAuditAction(jayla, "export.anything"), false);
  assert.equal(canViewAuditAction(jayla, "access.super_admin_granted"), false);
  assert.equal(canViewAuditAction(jayla, "access.super_admin_revoked"), false);
  assert.equal(canViewAuditAction(jayla, "access.super_admin_permissions_updated"), false);

  // Primary Super Admin retains visibility to all audit actions
  assert.equal(canViewAuditAction(primary, "payroll.hours_approved"), true);
  assert.equal(canViewAuditAction(primary, "export.retailer_invoice_generated"), true);
  assert.equal(canViewAuditAction(primary, "access.super_admin_granted"), true);
});

test("5. Restricted routes and API handlers enforce capability checks on direct access", async () => {
  const [
    payrollPage,
    payrollExportRoute,
    invoicesPage,
    invoiceDetailPage,
    invoicePdfRoute,
    financePage,
    adminsPage,
    adminShell,
    consoleLayout,
  ] = await Promise.all([
    readFile(new URL("../app/super-admin/(console)/payroll/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/super-admin/(console)/payroll/export/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/super-admin/(console)/invoices/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/super-admin/(console)/invoices/[id]/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/api/super-admin/invoices/[id]/pdf/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/super-admin/(console)/finance/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/super-admin/(console)/admins/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../components/super-admin/AdminShell.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/super-admin/(console)/layout.tsx", import.meta.url), "utf8"),
  ]);

  // Page & API route gates
  assert.match(payrollPage, /requireSuperAdminPermission\("payroll"\)/);
  assert.match(payrollExportRoute, /hasSuperAdminPermission\(admin,\s*"payroll"\)/);
  assert.match(invoicesPage, /requireSuperAdminPermission\("invoices"\)/);
  assert.match(invoiceDetailPage, /requireSuperAdminPermission\("invoices"\)/);
  assert.match(invoicePdfRoute, /hasSuperAdminPermission\(admin,\s*"invoices"\)/);
  assert.match(financePage, /requireSuperAdminPermission\("finance"\)/);
  assert.match(adminsPage, /requireSuperAdminPermission\("manage_admins"\)/);
  assert.match(adminsPage, /adminDb\("manage_admins"\)/);

  // Sidebar filters Invoices, Finance/Payments, Payroll, and Admin Access dynamically
  assert.match(consoleLayout, /permissions=\{admin\.permissions\}/);
  assert.match(adminShell, /requiredPermission:\s*"invoices"/);
  assert.match(adminShell, /requiredPermission:\s*"finance"/);
  assert.match(adminShell, /requiredPermission:\s*"payroll"/);
  assert.match(adminShell, /requiredPermission:\s*"manage_admins"/);
  assert.match(adminShell, /hasPermission\(permissions,\s*item\.requiredPermission\)/);
});

test("6. Server actions, invoice service layer, and snapshot loader enforce granular permissions", async () => {
  const [actionsFile, invoicesServer, snapshotFile] = await Promise.all([
    readFile(new URL("../app/actions/super-admin.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/invoices/server.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/admin/snapshot.ts", import.meta.url), "utf8"),
  ]);

  // Admin management actions require manage_admins
  assert.match(actionsFile, /export async function grantSuperAdminAction[\s\S]*?guard\("manage_admins"\)/);
  assert.match(actionsFile, /export async function revokeSuperAdminAction[\s\S]*?guard\("manage_admins"\)/);

  // Payroll actions require payroll
  for (const fn of [
    "recordShiftHoursAction",
    "reviewShiftHoursAction",
    "setPayrollStatusAction",
    "setWorkerPayrollIdAction",
    "verifyAdpConnectionAction",
    "submitPayrollToAdpAction",
  ]) {
    assert.match(
      actionsFile,
      new RegExp(`export async function ${fn}[\\s\\S]*?guard\\("payroll"\\)`),
      `${fn} must require payroll permission`,
    );
  }

  // Invoice actions require invoices
  assert.match(actionsFile, /export async function generateRetailerInvoiceAction[\s\S]*?guard\("invoices"\)/);
  assert.match(actionsFile, /export async function sendRetailerInvoiceEmailAction[\s\S]*?guard\("invoices"\)/);

  // Permitted operational actions remain accessible to active Super Admins
  for (const fn of [
    "sendAdminEmail",
    "adminToggleShiftVisibilityAction",
    "adminExtendShiftAction",
    "adminEditShiftAction",
    "adminRenewShiftAction",
    "adminDeleteShiftAction",
  ]) {
    assert.match(
      actionsFile,
      new RegExp(`export async function ${fn}[\\s\\S]*?const denied = await guard\\(\\);`),
      `${fn} must remain accessible to permitted Super Admins`,
    );
  }

  // Invoice service layer enforces invoices permission everywhere
  assert.match(invoicesServer, /adminDb\("invoices"\)/);
  assert.match(invoicesServer, /loadAllInvoicesSafe[\s\S]*?assertSuperAdminPermission\("invoices"\)/);
  assert.match(invoicesServer, /loadInvoiceEmailLogs[\s\S]*?assertSuperAdminPermission\("invoices"\)/);
  assert.match(invoicesServer, /generateRetailerInvoiceForShift[\s\S]*?assertSuperAdminPermission\("invoices"\)/);
  assert.match(invoicesServer, /sendRetailerInvoiceEmailById[\s\S]*?assertSuperAdminPermission\("invoices"\)/);

  // Snapshot skips payroll & finance tables and scrubs paid shift totals when caller lacks permissions
  assert.match(snapshotFile, /hasSuperAdminPermission\(admin,\s*"finance"\)/);
  assert.match(snapshotFile, /hasSuperAdminPermission\(admin,\s*"payroll"\)/);
  assert.match(snapshotFile, /if \(!canAccessFinance\)\s*\{[\s\S]*?s\.amount_paid_cents = null;[\s\S]*?s\.paid_at = null;/);
});

test("7. Permitted pages strip embedded payroll, invoice, and payment data when caller lacks those capabilities", async () => {
  const [
    dashboardPage,
    analyticsPage,
    retailersPage,
    retailerDetailPage,
    workerDetailPage,
    shiftsPage,
    shiftDetailPage,
    communicationsPage,
    auditPage,
  ] = await Promise.all([
    readFile(new URL("../app/super-admin/(console)/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/super-admin/(console)/analytics/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/super-admin/(console)/retailers/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/super-admin/(console)/retailers/[id]/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/super-admin/(console)/workers/[id]/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/super-admin/(console)/shifts/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/super-admin/(console)/shifts/[id]/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/super-admin/(console)/communications/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/super-admin/(console)/audit/page.tsx", import.meta.url), "utf8"),
  ]);

  assert.match(dashboardPage, /canAccessFinance \?/);
  assert.match(analyticsPage, /canAccessFinance \?/);
  assert.match(retailersPage, /canAccessFinance \?/);
  assert.match(retailerDetailPage, /canAccessFinance \?/);
  assert.match(workerDetailPage, /canAccessPayroll \?/);
  assert.match(workerDetailPage, /canAccessFinance[\s\S]*?stripe_subscription_id[\s\S]*?stripe_customer_id/);
  assert.match(shiftsPage, /canAccessInvoices[\s\S]*?loadAllInvoicesSafe\(\)/);
  assert.match(shiftsPage, /canAccessPayroll/);
  assert.match(shiftsPage, /canAccessFinance/);
  assert.match(shiftDetailPage, /canAccessInvoices[\s\S]*?getInvoiceByShiftId/);
  assert.match(shiftDetailPage, /worker && canAccessPayroll/);
  assert.match(shiftDetailPage, /canAccessFinance \?/);
  assert.match(communicationsPage, /canAccessInvoices[\s\S]*?retailer_invoice_email_logs/);
  assert.match(auditPage, /canViewAuditAction\(admin\.permissions,\s*row\.action\)/);
});

test("8. Migration 0022 enforces DB-level columns, Primary-only constraint, RLS policies, and SECURITY DEFINER RPCs", async () => {
  const sql = await readFile(
    new URL("../supabase/migrations/0022_super_admin_granular_permissions.sql", import.meta.url),
    "utf8",
  );

  // Columns and structural Primary-only constraint
  assert.match(sql, /add column if not exists can_access_payroll/i);
  assert.match(sql, /add column if not exists can_access_invoices/i);
  assert.match(sql, /add column if not exists can_access_finance/i);
  assert.match(sql, /add column if not exists can_manage_admins/i);
  assert.match(sql, /check \(not can_manage_admins or is_primary\)/i);

  // Explicit Jayla restriction & Primary preservation
  assert.match(sql, /where is_primary = true/i);
  assert.match(sql, /jayla\.moreno@shiftsupport\.net/i);

  // Helper functions
  assert.match(sql, /create or replace function public\.can_access_payroll\(\)/i);
  assert.match(sql, /create or replace function public\.can_access_invoices\(\)/i);
  assert.match(sql, /create or replace function public\.can_access_finance\(\)/i);
  assert.match(sql, /create or replace function public\.can_manage_super_admins\(\)/i);

  // RLS policies tightened without breaking store/worker access
  assert.match(sql, /create policy super_admins_select_admins[\s\S]*?user_id = auth\.uid\(\)/i);
  assert.match(sql, /create policy admin_audit_log_select_admins[\s\S]*?can_access_payroll\(\)[\s\S]*?can_access_invoices\(\)/i);
  assert.match(sql, /create policy admin_communications_select_admins[\s\S]*?can_access_invoices\(\)[\s\S]*?ShiftSupport Invoice/i);
  assert.match(sql, /create policy worker_payroll_identities_select_admins[\s\S]*?public\.can_access_payroll\(\)/i);
  assert.match(sql, /create policy shift_time_entries_select[\s\S]*?public\.can_access_payroll\(\)[\s\S]*?is_shift_store_member/i);
  assert.match(sql, /create policy retailer_invoices_select_super_admin[\s\S]*?public\.can_access_invoices\(\)/i);
  assert.match(sql, /create policy retailer_invoice_email_logs_select_super_admin[\s\S]*?public\.can_access_invoices\(\)/i);

  // RPCs tightened & explicit REVOKE/GRANT enforced
  assert.match(sql, /create or replace function public\.submit_shift_hours[\s\S]*?public\.can_access_payroll\(\)/i);
  assert.match(sql, /create or replace function public\.review_shift_hours[\s\S]*?public\.can_access_payroll\(\)/i);
  assert.match(sql, /create or replace function public\.set_payroll_status[\s\S]*?public\.can_access_payroll\(\)/i);
  assert.match(sql, /create or replace function public\.set_worker_payroll_identity[\s\S]*?public\.can_access_payroll\(\)/i);
  assert.match(sql, /create or replace function public\.update_super_admin_permissions[\s\S]*?is_primary_super_admin\(\)/i);
  assert.match(sql, /revoke all on function public\.submit_shift_hours[\s\S]*?from public, anon/i);
  assert.match(sql, /revoke all on function public\.grant_super_admin[\s\S]*?from public, anon/i);
});

test("9. Migration 0022 admin_log_action preserves migration 0019 shift.* prefix and gates export.payroll% on payroll permission", async () => {
  const [sql0019, sql0022] = await Promise.all([
    readFile(
      new URL("../supabase/migrations/0019_super_admin_shift_management.sql", import.meta.url),
      "utf8",
    ),
    readFile(
      new URL("../supabase/migrations/0022_super_admin_granular_permissions.sql", import.meta.url),
      "utf8",
    ),
  ]);

  const regex0019 = sql0019.match(/p_action\s+!~\s+'([^']+)'/i);
  const regex0022 = sql0022.match(/create or replace function public\.admin_log_action[\s\S]*?p_action\s+!~\s+'([^']+)'/i);
  assert.ok(regex0019, "Migration 0019 must define admin_log_action action regex");
  assert.ok(regex0022, "Migration 0022 must define admin_log_action action regex");

  // Migration 0022 must not drop any prefix allowed by Migration 0019 (including `shift`)
  assert.equal(regex0022[1], regex0019[1]);

  const allowedPattern = new RegExp(regex0022[1]);
  assert.equal(allowedPattern.test("shift.updated"), true);
  assert.equal(allowedPattern.test("shift.visibility_changed"), true);
  assert.equal(allowedPattern.test("shift.deleted"), true);
  assert.equal(allowedPattern.test("export.payroll_csv"), true);
  assert.equal(allowedPattern.test("export.retailer_invoice_generated"), true);
  assert.equal(allowedPattern.test("payroll.hours_approved"), true);
  assert.equal(allowedPattern.test("access.super_admin_granted"), false);

  // Extract admin_log_action body from Migration 0022 and verify capability gates
  const fnMatch = sql0022.match(
    /create or replace function public\.admin_log_action\([\s\S]*?\$\$;$/m,
  );
  assert.ok(fnMatch, "Migration 0022 must contain admin_log_action function body");
  const fnBody = fnMatch[0];

  assert.match(
    fnBody,
    /if\s+\(p_action like 'payroll\.%'\s+or\s+p_action like 'export\.payroll%'\)\s+and not public\.can_access_payroll\(\)\s+then/i,
  );
  assert.match(
    fnBody,
    /if\s+p_action like 'export\.retailer_invoice%'\s+and not public\.can_access_invoices\(\)\s+then/i,
  );
});
