import { NextResponse, type NextRequest } from "next/server";
import type { EmailOtpType } from "@supabase/supabase-js";
import { isPasswordSetupCallbackType } from "@/lib/auth/password-setup";
import { createClient } from "@/lib/supabase/server";

const ALLOWED_OTP_TYPES = new Set<EmailOtpType>([
  "signup",
  "invite",
  "magiclink",
  "recovery",
  "email_change",
  "email",
]);

function resolveRedirectBase(request: NextRequest, origin: string): string {
  const forwardedHost = request.headers.get("x-forwarded-host");
  return process.env.NODE_ENV === "development" || !forwardedHost
    ? origin
    : `https://${forwardedHost}`;
}

/**
 * Landing point for Supabase email links (confirm signup, invitation, password reset).
 * Exchanges the one-time code or token_hash for a session cookie, then forwards on.
 */
export async function GET(request: NextRequest) {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get("code");
  const tokenHash = searchParams.get("token_hash");
  const rawType = searchParams.get("type") as EmailOtpType | null;
  const errorParam = searchParams.get("error") ?? searchParams.get("error_code");
  const explicitNext = searchParams.get("next");
  const nextParam = explicitNext ?? "/";
  // "//evil.com" starts with "/" but is a protocol-relative absolute URL,
  // so it has to be excluded explicitly.
  const next =
    nextParam.startsWith("/") && !nextParam.startsWith("//") && !nextParam.startsWith("/\\")
      ? nextParam
      : "/";
  const base = resolveRedirectBase(request, origin);
  const isInviteFlow =
    rawType === "invite" || next.startsWith("/reset-password?type=invite");
  const isRecoveryFlow =
    !isInviteFlow && (next.startsWith("/reset-password") || rawType === "recovery");

  const expiredOrInvalidRedirect = () => {
    if (isInviteFlow) {
      return NextResponse.redirect(`${base}/reset-password?type=invite&error=expired_link`);
    }
    if (isRecoveryFlow) {
      return NextResponse.redirect(`${base}/forgot-password?error=expired_link`);
    }
    return NextResponse.redirect(`${base}/worker/login?error=invalid_link`);
  };

  if (errorParam) {
    return expiredOrInvalidRedirect();
  }

  // If a recovery or invite link arrives at /auth/callback with ?token_hash=...,
  // forward the token_hash straight to /reset-password without consuming it on GET,
  // so mail scanners that prefetch links cannot spend the one-time token.
  if (!code && tokenHash && isPasswordSetupCallbackType(rawType)) {
    const resetUrl = new URL("/reset-password", base);
    resetUrl.searchParams.set("token_hash", tokenHash);
    resetUrl.searchParams.set("type", rawType);
    return NextResponse.redirect(resetUrl.toString());
  }

  const supabase = await createClient();

  if (code) {
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (error) {
      return expiredOrInvalidRedirect();
    }
    if (rawType === "invite" && !explicitNext) {
      return NextResponse.redirect(`${base}/reset-password?type=invite`);
    }
    return NextResponse.redirect(`${base}${next}`);
  }

  if (tokenHash && rawType && ALLOWED_OTP_TYPES.has(rawType)) {
    const { error } = await supabase.auth.verifyOtp({
      type: rawType,
      token_hash: tokenHash,
    });
    if (error) {
      return expiredOrInvalidRedirect();
    }
    return NextResponse.redirect(`${base}${next}`);
  }

  // An expired or reused link arrives here with no code (Supabase adds `error` /
  // `error_code` instead): route invite and recovery flows to their own pages
  // rather than a Worker login page.
  return expiredOrInvalidRedirect();
}
