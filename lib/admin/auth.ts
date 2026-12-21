import "server-only";

import { cache } from "react";
import { notFound, redirect } from "next/navigation";
import type { User } from "@supabase/supabase-js";

import { getUser } from "@/lib/auth/session";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  hasPermission,
  resolveSuperAdminPermissions,
  type SuperAdminPermission,
  type SuperAdminPermissionRow,
  type SuperAdminPermissions,
} from "./permissions";

export type { SuperAdminPermission, SuperAdminPermissions };

/**
 * Super Admin authorisation for the Operations Control Center.
 *
 * Membership lives in `public.super_admins` (migration 0010), never in
 * `profiles.role`, so no worker/retailer signup path can produce it. The
 * lookup below runs through the caller's own RLS-bound session: the SELECT
 * policy on `super_admins` only returns rows to an active Super Admin, so a
 * worker or retailer gets nothing back no matter what they send.
 *
 * Granular permissions (`can_access_payroll`, `can_access_invoices`,
 * `can_access_finance`, `can_manage_admins` — migration 0022) fail closed:
 * secondary Super Admins receive `false` unless explicitly enabled in the
 * database, and `canManageAdmins` is structurally restricted to Primary only.
 *
 * Fails closed — a missing table, a network error, anything unexpected means
 * "not a Super Admin".
 */

export interface SuperAdminAccount {
  user: User;
  email: string;
  fullName: string | null;
  isPrimary: boolean;
  grantedAt: string;
  permissions: SuperAdminPermissions;
}

function isMissingPermissionColumnError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false;
  if (error.code === "42703" || error.code === "PGRST204") return true;
  return /can_access_payroll|can_access_invoices|can_access_finance|can_manage_admins/i.test(
    error.message ?? "",
  );
}

export const getSuperAdmin = cache(async (): Promise<SuperAdminAccount | null> => {
  const user = await getUser();
  if (!user) return null;

  try {
    const supabase = await createClient();
    let { data, error } = await supabase
      .from("super_admins")
      .select(
        "user_id,email,full_name,is_primary,status,granted_at,can_access_payroll,can_access_invoices,can_access_finance,can_manage_admins",
      )
      .eq("user_id", user.id)
      .eq("status", "active")
      .maybeSingle();

    // Graceful fallback before migration 0022 is applied in an environment:
    // read the base columns and fail closed for non-primary accounts.
    if (error && isMissingPermissionColumnError(error)) {
      const fallback = await supabase
        .from("super_admins")
        .select("user_id,email,full_name,is_primary,status,granted_at")
        .eq("user_id", user.id)
        .eq("status", "active")
        .maybeSingle();
      data = fallback.data as typeof data;
      error = fallback.error;
    }

    if (error) {
      console.error("[super-admin] Access lookup failed:", error.message);
      return null;
    }
    if (!data) return null;

    const row = data as unknown as SuperAdminPermissionRow & {
      user_id: string;
      email: string | null;
      full_name: string | null;
      is_primary: boolean;
      status: string;
      granted_at: string;
    };

    return {
      user,
      email: row.email ?? user.email ?? "",
      fullName: row.full_name ?? null,
      isPrimary: Boolean(row.is_primary),
      grantedAt: row.granted_at,
      permissions: resolveSuperAdminPermissions(row),
    };
  } catch (error) {
    console.error(
      "[super-admin] Access lookup threw:",
      error instanceof Error ? error.message : "unknown error",
    );
    return null;
  }
});

export function hasSuperAdminPermission(
  admin: SuperAdminAccount | null | undefined,
  permission: SuperAdminPermission,
): boolean {
  return hasPermission(admin?.permissions, permission);
}

/**
 * Gate for every Super Admin page and layout.
 * Signed out -> Super Admin login. Signed in without access -> 404, so the
 * console does not confirm it exists to a worker or retailer who guesses the URL.
 */
export async function requireSuperAdmin(): Promise<SuperAdminAccount> {
  const user = await getUser();
  if (!user) redirect("/super-admin/login");

  const admin = await getSuperAdmin();
  if (!admin) notFound();

  return admin;
}

/**
 * Gate for restricted Super Admin pages (Payroll, Invoices, Finance, Admin Access).
 * Signed out -> Super Admin login. Signed in without the required capability -> 404
 * so direct URL navigation cannot bypass sidebar restrictions.
 */
export async function requireSuperAdminPermission(
  permission: SuperAdminPermission,
): Promise<SuperAdminAccount> {
  const admin = await requireSuperAdmin();
  if (!hasSuperAdminPermission(admin, permission)) notFound();
  return admin;
}

export class NotAuthorisedError extends Error {
  constructor() {
    super("Not authorised.");
    this.name = "NotAuthorisedError";
  }
}

/** For server actions and route handlers: throws instead of redirecting. */
export async function assertSuperAdmin(): Promise<SuperAdminAccount> {
  const admin = await getSuperAdmin();
  if (!admin) throw new NotAuthorisedError();
  return admin;
}

/** For restricted server actions, service functions, and API handlers. */
export async function assertSuperAdminPermission(
  permission: SuperAdminPermission,
): Promise<SuperAdminAccount> {
  const admin = await assertSuperAdmin();
  if (!hasSuperAdminPermission(admin, permission)) {
    throw new NotAuthorisedError();
  }
  return admin;
}

/**
 * The ONLY way the admin data layer obtains a service-role client. It
 * re-authorises the caller first, so a data function imported somewhere it
 * should not be still refuses to run for anyone but a Super Admin.
 */
export async function adminDb(requiredPermission?: SuperAdminPermission) {
  if (requiredPermission) {
    await assertSuperAdminPermission(requiredPermission);
  } else {
    await assertSuperAdmin();
  }
  return createAdminClient();
}
