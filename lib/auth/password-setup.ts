import type { UserRole } from "@/lib/supabase/types";
import type { FieldErrors, FormState } from "@/lib/validation";

/**
 * Scanner-safe password setup & invitation acceptance helpers.
 *
 * Pure module (no `server-only` or Next.js runtime imports) so it can be shared
 * between `/auth/callback`, `/reset-password`, `updatePassword`, and unit tests.
 */

export type PasswordSetupOtpType = "recovery" | "invite";

export const EXPIRED_RECOVERY_LINK =
  "This reset link has expired or has already been used. Please request a new one.";

export const EXPIRED_INVITE_LINK =
  "This invitation link has expired or has already been used. Please ask your administrator for a new invitation, or sign in if you already set your password.";

/**
 * Normalises the `type` query/form parameter for `/reset-password` and `updatePassword`.
 *
 * - Omitted/empty `type` or `"recovery"` -> `"recovery"` (preserves existing reset links)
 * - `"invite"` -> `"invite"`
 * - Any other value -> `null` (rejected)
 */
export function parsePasswordSetupOtpType(
  rawType: string | null | undefined,
): PasswordSetupOtpType | null {
  const normalized = (rawType ?? "").trim().toLowerCase();
  if (!normalized || normalized === "recovery") return "recovery";
  if (normalized === "invite") return "invite";
  return null;
}

/**
 * Returns true when an incoming `/auth/callback` `type` parameter belongs to a
 * password-setup email (`recovery` or `invite`) whose `token_hash` must be
 * forwarded to `/reset-password` without being consumed on `GET`.
 */
export function isPasswordSetupCallbackType(
  rawType: string | null | undefined,
): rawType is PasswordSetupOtpType {
  return rawType === "recovery" || rawType === "invite";
}

export function expiredPasswordSetupMessage(otpType: PasswordSetupOtpType): string {
  return otpType === "invite" ? EXPIRED_INVITE_LINK : EXPIRED_RECOVERY_LINK;
}

/**
 * Resolves where to send an authenticated user after setting or resetting their password.
 *
 * - Retailer accounts -> `/retailer/dashboard`
 * - Worker accounts -> `/worker/dashboard`
 * - Active Super Admins -> `/super-admin`
 * - Role-less / dedicated operations accounts (such as a newly invited operations
 *   account awaiting `grant_super_admin()`) -> `/super-admin/login` (never `/worker/login`).
 */
export function resolvePostPasswordSetupRedirect(input: {
  role: UserRole | null;
  isSuperAdmin: boolean;
  hasWorkerRecord?: boolean;
  hasStoreUserRecord?: boolean;
}): string {
  if (input.role === "retailer" || input.hasStoreUserRecord) {
    return "/retailer/dashboard";
  }
  if (input.role === "worker" || input.hasWorkerRecord) {
    return "/worker/dashboard";
  }
  if (input.isSuperAdmin) {
    return "/super-admin";
  }
  return "/super-admin/login";
}

export interface PasswordSetupAuthUser {
  id: string;
  email?: string | null;
  app_metadata?: Record<string, unknown> | null;
  user_metadata?: Record<string, unknown> | null;
}

export interface PasswordSetupDependencies {
  validatePassword(password: string, confirmPassword: string, errors: FieldErrors): void;
  verifyOtp(params: {
    type: PasswordSetupOtpType;
    token_hash: string;
  }): Promise<{ error: { code?: string; message: string } | null }>;
  getUser(): Promise<PasswordSetupAuthUser | null>;
  updateUserPassword(
    password: string,
  ): Promise<{ error: { code?: string; message: string } | null }>;
  signOutOthers(): Promise<void>;
  resolveRedirectTo(user: PasswordSetupAuthUser): Promise<string>;
  onError?(scope: string, detail: unknown): void;
}

/**
 * Executes scanner-safe OTP verification (`recovery` or `invite`) and password
 * update on form submission.
 *
 * Validates the password fields BEFORE calling `verifyOtp` so a typo never
 * consumes the one-time token, and marks `tokenConsumed` if `updateUser` later
 * rejects the chosen password so retries use the established session.
 */
export async function executePasswordSetup(
  input: {
    password: string;
    confirmPassword: string;
    tokenHash: string;
    rawTokenType?: string | null;
  },
  deps: PasswordSetupDependencies,
): Promise<FormState> {
  const logError = deps.onError ?? ((scope, detail) => console.error(scope, detail));
  const otpType = parsePasswordSetupOtpType(input.rawTokenType);
  if (!otpType) {
    return {
      error: EXPIRED_RECOVERY_LINK,
      values: { linkExpired: "1" },
    };
  }

  const fieldErrors: FieldErrors = {};
  deps.validatePassword(input.password, input.confirmPassword, fieldErrors);
  // Validated before the token is verified, so a typo never uses up the link.
  if (Object.keys(fieldErrors).length > 0) {
    return { fieldErrors };
  }

  const expiredMessage = expiredPasswordSetupMessage(otpType);
  const expiredValues: Record<string, string> =
    otpType === "invite"
      ? { linkExpired: "1", tokenType: "invite" }
      : { linkExpired: "1" };

  if (input.tokenHash) {
    const { error } = await deps.verifyOtp({
      type: otpType,
      token_hash: input.tokenHash,
    });
    if (error) {
      logError("[updatePassword] verifyOtp:", error.code ?? error.message);
      return { error: expiredMessage, values: expiredValues };
    }
  }

  const user = await deps.getUser();
  if (!user) {
    return { error: expiredMessage, values: expiredValues };
  }

  const { error } = await deps.updateUserPassword(input.password);
  if (error) {
    // The token (if any) is spent now, but the session it created is valid:
    // the form retries on the session instead of the used token.
    const retryValues: Record<string, string> = {};
    if (input.tokenHash) retryValues.tokenConsumed = "1";
    if (otpType === "invite") retryValues.tokenType = "invite";
    const retry = Object.keys(retryValues).length > 0 ? retryValues : undefined;

    if (error.code === "same_password") {
      return {
        fieldErrors: {
          password: "Choose a password you haven't used for this account before.",
        },
        values: retry,
      };
    }
    if (error.code === "weak_password") {
      return {
        fieldErrors: {
          password: "That password is too weak. Try a longer one with a mix of characters.",
        },
        values: retry,
      };
    }
    logError("[updatePassword] updateUser:", error.code ?? error.message);
    return {
      error: "We couldn't update your password. Please try again.",
      values: retry,
    };
  }

  try {
    await deps.signOutOthers();
  } catch (signOutError) {
    logError("[updatePassword] signOut others:", signOutError);
  }

  const redirectTo = await deps.resolveRedirectTo(user);
  return {
    success:
      otpType === "invite"
        ? "Your password has been set."
        : "Your password has been updated.",
    redirectTo,
  };
}
