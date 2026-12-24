import type { Metadata } from "next";
import { redirect } from "next/navigation";
import AuthLayout from "@/components/auth/AuthLayout";
import {
  Alert,
} from "@/components/ui/Form";
import { buttonClass } from "@/components/ui/buttonClass";
import { parsePasswordSetupOtpType } from "@/lib/auth/password-setup";
import { getUser } from "@/lib/auth/session";
import ResetPasswordForm from "./ResetForm";

export const metadata: Metadata = {
  title: "Set a new password | ShiftSupport",
  // The reset or invite token is in this page's URL; never pass it on in a Referer.
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

/**
 * The page opened by password-reset and account-invitation emails.
 *
 * Branded templates link here with `?token_hash=…&type=recovery` or
 * `?token_hash=…&type=invite`. The one-time token is NOT verified on load —
 * only when the password form is submitted — so link scanners that prefetch
 * the URL ahead of the recipient cannot spend it. Older links go through
 * `/auth/callback` first (or arrive with `?code=…`) and arrive here with a
 * session instead.
 */
export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ token_hash?: string; type?: string; code?: string; error?: string; error_code?: string }>;
}) {
  const params = await searchParams;
  const hasError = Boolean(params.error || params.error_code);
  const otpType = parsePasswordSetupOtpType(params.type);
  const isInvite = params.type?.trim().toLowerCase() === "invite";

  if (params.code && !hasError) {
    const nextPath = isInvite ? "/reset-password?type=invite" : "/reset-password";
    redirect(`/auth/callback?code=${encodeURIComponent(params.code)}&next=${encodeURIComponent(nextPath)}`);
  }

  const tokenHash =
    otpType && params.token_hash && !hasError
      ? params.token_hash
      : undefined;
  const user = tokenHash || hasError ? null : await getUser();
  const canReset = Boolean(tokenHash || user);

  return (
    <AuthLayout
      badge={isInvite ? "Account invitation" : "Account help"}
      asideTitle={isInvite ? "Finish setting up your account." : "Choose something new."}
      asideText={
        isInvite
          ? "Set a strong password to activate your ShiftSupport account. Once saved, you'll be signed straight in."
          : "Pick a password you don't use anywhere else. Once it's saved you're signed straight in."
      }
      points={[
        "At least 8 characters",
        "Mix letters, numbers and symbols for a stronger password",
        isInvite
          ? "Your email address is confirmed as soon as your password is saved"
          : "Other devices signed in to your account are signed out",
      ]}
      eyebrow={isInvite ? "Invitation" : "Password reset"}
      title={
        canReset
          ? isInvite
            ? "Set your password"
            : "Set a new password"
          : isInvite
            ? "Invitation link expired"
            : "Link expired"
      }
      subtitle={
        canReset
          ? isInvite
            ? "Choose a password to finish setting up your ShiftSupport account."
            : "Enter a new password for your ShiftSupport account."
          : isInvite
            ? "This invitation link is no longer valid."
            : "This reset link is no longer valid."
      }
      footer={
        <>
          Need help? <a href="/contact">Contact us</a>
        </>
      }
    >
      {canReset ? (
        <ResetPasswordForm tokenHash={tokenHash} tokenType={otpType ?? "recovery"} />
      ) : isInvite ? (
        <div style={{ display: "grid", gap: 18, justifyItems: "start" }}>
          <Alert tone="error">
            Invitation links can only be used once and expire after a limited time. Ask your administrator for a new invitation, or sign in if you already set your password.
          </Alert>
          <a className={buttonClass("primary")} href="/super-admin/login">
            Go to operations sign-in <span aria-hidden="true">→</span>
          </a>
        </div>
      ) : (
        <div style={{ display: "grid", gap: 18, justifyItems: "start" }}>
          <Alert tone="error">
            Password reset links can only be used once and expire after an hour.
          </Alert>
          <a className={buttonClass("primary")} href="/forgot-password">
            Request a new link <span aria-hidden="true">→</span>
          </a>
        </div>
      )}
    </AuthLayout>
  );
}
