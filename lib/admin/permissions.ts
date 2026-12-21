/**
 * Granular capability model for Super Admin accounts.
 *
 * Pure module (no `server-only` / Next.js imports) so it can be unit-tested
 * directly and shared cleanly between server guards, data loaders, and
 * navigation rendering.
 *
 * Design principles:
 *  - Primary Super Admin (`is_primary = true`) always holds every permission.
 *  - Secondary Super Admins fail CLOSED (`false`) for sensitive capabilities
 *    (Payroll, Invoices, Historical Finance/Payments, Admin Management) unless
 *    explicitly granted in `public.super_admins`.
 *  - Super Admin management (`manage_admins`) is structurally restricted to
 *    the Primary Super Admin only — secondary Super Admins can never grant,
 *    revoke, or modify any Super Admin's access or permissions.
 */

export type SuperAdminPermission =
  | "payroll"
  | "invoices"
  | "finance"
  | "manage_admins";

export interface SuperAdminPermissions {
  canAccessPayroll: boolean;
  canAccessInvoices: boolean;
  canAccessFinance: boolean;
  canManageAdmins: boolean;
}

export interface SuperAdminPermissionRow {
  is_primary?: boolean | null;
  status?: string | null;
  can_access_payroll?: boolean | null;
  can_access_invoices?: boolean | null;
  can_access_finance?: boolean | null;
  can_manage_admins?: boolean | null;
}

export const FULL_SUPER_ADMIN_PERMISSIONS: Readonly<SuperAdminPermissions> = {
  canAccessPayroll: true,
  canAccessInvoices: true,
  canAccessFinance: true,
  canManageAdmins: true,
};

export const RESTRICTED_SECONDARY_PERMISSIONS: Readonly<SuperAdminPermissions> = {
  canAccessPayroll: false,
  canAccessInvoices: false,
  canAccessFinance: false,
  canManageAdmins: false,
};

/**
 * Resolves effective permissions for a `public.super_admins` row.
 *
 * Fails closed:
 *  - Inactive / revoked rows receive zero permissions.
 *  - Primary active Super Admins always receive full permissions.
 *  - Secondary active Super Admins only receive `payroll`, `invoices`, or
 *    `finance` if the corresponding database boolean is explicitly `true`,
 *    and NEVER receive `canManageAdmins`.
 */
export function resolveSuperAdminPermissions(
  row: SuperAdminPermissionRow | null | undefined,
): SuperAdminPermissions {
  if (!row || (row.status !== undefined && row.status !== null && row.status !== "active")) {
    return { ...RESTRICTED_SECONDARY_PERMISSIONS };
  }

  if (row.is_primary === true) {
    return { ...FULL_SUPER_ADMIN_PERMISSIONS };
  }

  return {
    canAccessPayroll: row.can_access_payroll === true,
    canAccessInvoices: row.can_access_invoices === true,
    canAccessFinance: row.can_access_finance === true,
    // Structural safeguard: only the Primary Super Admin can ever manage admins.
    canManageAdmins: false,
  };
}

export function hasPermission(
  permissions: SuperAdminPermissions | null | undefined,
  permission: SuperAdminPermission,
): boolean {
  if (!permissions) return false;
  switch (permission) {
    case "payroll":
      return permissions.canAccessPayroll === true;
    case "invoices":
      return permissions.canAccessInvoices === true;
    case "finance":
      return permissions.canAccessFinance === true;
    case "manage_admins":
      return permissions.canManageAdmins === true;
    default:
      return false;
  }
}

/**
 * Determines whether a given `admin_audit_log.action` is visible to a caller
 * with the provided permissions. Prevents payroll, invoice, or admin-access
 * audit metadata from leaking to restricted secondary Super Admins.
 */
export function canViewAuditAction(
  permissions: SuperAdminPermissions | null | undefined,
  action: string,
): boolean {
  if (!permissions) return false;
  if (action.startsWith("access.")) return permissions.canManageAdmins;
  if (action.startsWith("payroll.")) return permissions.canAccessPayroll;
  if (action.startsWith("export.payroll")) return permissions.canAccessPayroll;
  if (action.startsWith("export.retailer_invoice")) return permissions.canAccessInvoices;
  if (action.startsWith("export.")) {
    return permissions.canAccessInvoices || permissions.canAccessPayroll;
  }
  return true;
}
