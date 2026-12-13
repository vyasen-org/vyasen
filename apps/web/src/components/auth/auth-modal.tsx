import * as Dialog from "@radix-ui/react-dialog";
import { zodResolver } from "@hookform/resolvers/zod";
import { ArrowLeft, ArrowRight, Mail, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { BrandLogo } from "@/components/brand-logo";
import { IdentityForm } from "./identity-form";
import { appName } from "@/lib/app-config";
import { ApiError, apiBaseUrl } from "@/lib/api-client";
import { adoptAuthSession } from "@/services/auth/auth.mutations";
import {
  authKeys,
  getAuthSession,
  useGoogleNonceQuery,
  useGoogleSignInMutation,
  useRequestEmailCodeMutation,
  useVerifyEmailCodeMutation,
} from "@/services/auth";
import {
  acknowledgeGoogleOAuthPopup,
  createGoogleOAuthPopupId,
  googleOAuthPopupChannelName,
  googleOAuthPopupMessageType,
  googleOAuthPopupName,
} from "@/services/auth/google-oauth-popup";

const emailSchema = z.object({
  email: z.string().trim().email("Enter a valid email address."),
});

const codeSchema = z.object({
  code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code to continue."),
});

type EmailValues = z.infer<typeof emailSchema>;
type CodeValues = z.infer<typeof codeSchema>;
type AuthStep = "email" | "verification";
const emailCodeResendCooldownSeconds = 2 * 60;

function GoogleMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 48 48" className="size-5">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5Z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.9c-.58 2.96-2.26 5.48-4.76 7.18l7.73 6C44.38 37.13 46.98 31.3 46.98 24.55Z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59A14.4 14.4 0 0 1 9.75 24c0-1.59.27-3.13.75-4.59l-7.98-6.2A23.9 23.9 0 0 0 0 24c0 3.87.93 7.53 2.56 10.78l7.97-6.19Z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.9-5.8l-7.73-6c-2.14 1.44-4.89 2.3-8.17 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48Z"
      />
    </svg>
  );
}

function maskEmail(email: string) {
  const [name, domain] = email.split("@");
  if (!name || !domain) return email;
  return `${name.slice(0, 2)}${"•".repeat(Math.max(4, name.length - 2))}@${domain}`;
}

function readableError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof TypeError) {
    return "Unable to reach the sign-in service. Check your connection and try again.";
  }
  return "Sign-in could not be completed. Please try again.";
}

export function AuthModal({
  onOpenChange,
  notice,
  open,
  suppressOneTap = false,
}: {
  onOpenChange: (open: boolean) => void;
  notice?: string;
  open: boolean;
  suppressOneTap?: boolean;
}) {
  const [step, setStep] = useState<AuthStep>("email");
  const [email, setEmail] = useState("");
  const [challengeId, setChallengeId] = useState("");
  const [code, setCode] = useState("");
  const [resendSeconds, setResendSeconds] = useState(0);
  const [feedback, setFeedback] = useState("");
  const [googleOAuthPending, setGoogleOAuthPending] = useState(false);
  const googlePopupRef = useRef<Window | null>(null);
  const googlePopupPollRef = useRef<number | null>(null);
  const googlePopupMessageRef = useRef<
    ((event: MessageEvent<unknown>) => void) | null
  >(null);
  const googlePopupChannelRef = useRef<BroadcastChannel | null>(null);
  const hasPromptedGoogleRef = useRef<string | null>(null);
  const queryClient = useQueryClient();
  const emailCodeMutation = useRequestEmailCodeMutation();
  const verifyEmailMutation = useVerifyEmailCodeMutation();
  const googleSignInMutation = useGoogleSignInMutation();
  const googleNonceQuery = useGoogleNonceQuery(open && step === "email");
  const googleReady = Boolean(
    googleNonceQuery.data?.clientId && googleNonceQuery.data.nonce,
  );

  const emailForm = useForm<EmailValues>({
    resolver: zodResolver(emailSchema),
    defaultValues: { email: "" },
  });
  const codeForm = useForm<CodeValues>({
    resolver: zodResolver(codeSchema),
    defaultValues: { code: "" },
  });

  // resetFlow and handleOpenChange are hoisted above the Google sign-in effect
  // so they can be listed in its dependency array.
  // resetFlow only touches refs and mutation.reset() — both are stable — so an
  // empty dependency array is correct (useCallback gives it a stable identity).
  const resetFlow = useCallback(() => {
    if (googlePopupPollRef.current !== null) {
      window.clearInterval(googlePopupPollRef.current);
      googlePopupPollRef.current = null;
    }
    if (googlePopupMessageRef.current) {
      window.removeEventListener("message", googlePopupMessageRef.current);
      googlePopupMessageRef.current = null;
    }
    googlePopupChannelRef.current?.close();
    googlePopupChannelRef.current = null;
    googlePopupRef.current?.close();
    googlePopupRef.current = null;
    setGoogleOAuthPending(false);
    setStep("email");
    setEmail("");
    setChallengeId("");
    setCode("");
    setResendSeconds(0);
    setFeedback("");
    emailForm.reset();
    codeForm.reset();
    emailCodeMutation.reset();
    verifyEmailMutation.reset();
    googleSignInMutation.reset();
    hasPromptedGoogleRef.current = null;
    window.google?.accounts?.id?.cancel?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // handleOpenChange must be stable so it can safely live in the Google
  // sign-in effect's dependency array without triggering spurious re-runs.
  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) resetFlow();
      onOpenChange(nextOpen);
    },
    [onOpenChange, resetFlow],
  );

  useEffect(() => {
    if (!open || step !== "verification" || resendSeconds <= 0) return;
    const timeoutId = window.setTimeout(
      () => setResendSeconds((remaining) => Math.max(0, remaining - 1)),
      1000,
    );
    return () => window.clearTimeout(timeoutId);
  }, [open, resendSeconds, step]);

  useEffect(
    () => () => {
      if (googlePopupPollRef.current !== null) {
        window.clearInterval(googlePopupPollRef.current);
      }
      if (googlePopupMessageRef.current) {
        window.removeEventListener("message", googlePopupMessageRef.current);
      }
      googlePopupChannelRef.current?.close();
      googlePopupRef.current?.close();
    },
    [],
  );

  // Seed the feedback message from the `notice` prop when the modal opens.
  // Using a ref-during-render pattern avoids the set-state-in-effect warning
  // while keeping the same semantics: notice is only applied once on open.
  const prevNoticeKey = useRef<string | undefined>(undefined);
  const noticeKey = open ? notice : undefined;
  if (prevNoticeKey.current !== noticeKey) {
    prevNoticeKey.current = noticeKey;
    if (open && notice) setFeedback(notice);
  }

  // Surface Google Nonce query errors in the feedback field.
  // Same ref-during-render pattern — the error is stable once set.
  const prevNonceError = useRef<unknown>(undefined);
  if (
    googleNonceQuery.isError &&
    open &&
    prevNonceError.current !== googleNonceQuery.error
  ) {
    prevNonceError.current = googleNonceQuery.error;
    setFeedback(readableError(googleNonceQuery.error));
  }

  // Guard to ensure Google Identity Services prompt() is called at most ONCE
  // per nonce and modal session, preventing infinite /gsi/status network loops.
  useEffect(() => {
    if (!open) {
      hasPromptedGoogleRef.current = null;
      window.google?.accounts?.id?.cancel?.();
    }
  }, [open]);

  useEffect(() => {
    const clientId = googleNonceQuery.data?.clientId;
    const nonce = googleNonceQuery.data?.nonce;
    if (!open || suppressOneTap || step !== "email" || !clientId || !nonce)
      return;
    if (hasPromptedGoogleRef.current === nonce) return;

    let active = true;
    let credentialSubmitted = false;
    const initializeGoogle = () => {
      if (!active || !window.google) return;
      hasPromptedGoogleRef.current = nonce;
      window.google.accounts.id.initialize({
        client_id: clientId,
        nonce,
        callback: (response) => {
          if (!active || credentialSubmitted || !response.credential) return;
          credentialSubmitted = true;
          googleSignInMutation.mutate(
            { credential: response.credential },
            {
              onSuccess: () => handleOpenChange(false),
              onError: (error) => {
                setFeedback(readableError(error));
                void queryClient.invalidateQueries({
                  queryKey: authKeys.googleNonce(),
                });
              },
            },
          );
        },
        auto_select: false,
        cancel_on_tap_outside: true,
      });
      window.google.accounts.id.prompt();
    };

    const scriptId = "google-identity-services";
    let script = document.getElementById(scriptId) as HTMLScriptElement | null;
    if (window.google) {
      initializeGoogle();
    } else {
      if (!script) {
        script = document.createElement("script");
        script.id = scriptId;
        script.src = "https://accounts.google.com/gsi/client";
        script.async = true;
        script.defer = true;
        document.head.append(script);
      }
      script.addEventListener("load", initializeGoogle);
      script.addEventListener("error", handleGoogleScriptError);
    }

    function handleGoogleScriptError() {
      if (active) {
        setFeedback("Google sign-in could not be loaded. Please try again.");
      }
    }

    return () => {
      active = false;
      // Strict Mode runs setup, cleanup, then setup again. If this prompt has
      // not delivered a credential, let the replacement effect initialize it.
      if (!credentialSubmitted && hasPromptedGoogleRef.current === nonce) {
        hasPromptedGoogleRef.current = null;
      }
      script?.removeEventListener("load", initializeGoogle);
      script?.removeEventListener("error", handleGoogleScriptError);
    };
  }, [
    googleNonceQuery.data,
    googleSignInMutation,
    handleOpenChange,
    open,
    queryClient,
    suppressOneTap,
    step,
  ]);

  function submitEmail(values: EmailValues) {
    setFeedback("");
    emailCodeMutation.mutate(
      { email: values.email },
      {
        onSuccess: (response) => {
          setEmail(values.email.trim().toLowerCase());
          setChallengeId(response.challengeId);
          setCode("");
          codeForm.reset();
          setFeedback(response.message);
          setResendSeconds(emailCodeResendCooldownSeconds);
          setStep("verification");
        },
        onError: (error) => {
          setFeedback(readableError(error));
          setResendSeconds(
            error instanceof ApiError ? (error.retryAfterSeconds ?? 0) : 0,
          );
        },
      },
    );
  }

  function resendCode() {
    if (resendSeconds > 0 || emailCodeMutation.isPending) return;
    setFeedback("");
    emailCodeMutation.mutate(
      { email },
      {
        onSuccess: (response) => {
          setChallengeId(response.challengeId);
          setCode("");
          codeForm.reset();
          setFeedback(response.message);
          setResendSeconds(emailCodeResendCooldownSeconds);
        },
        onError: (error) => {
          setFeedback(readableError(error));
          setResendSeconds(
            error instanceof ApiError ? (error.retryAfterSeconds ?? 0) : 0,
          );
        },
      },
    );
  }

  function submitCode(values: CodeValues) {
    if (!challengeId) {
      setFeedback("Request a new sign-in code before verifying.");
      return;
    }
    setFeedback("");
    verifyEmailMutation.mutate(
      { challengeId, email, code: values.code },
      {
        onSuccess: () => handleOpenChange(false),
        onError: (error) => setFeedback(readableError(error)),
      },
    );
  }

  async function finishGoogleOAuth(
    popup: Window,
    session: Awaited<ReturnType<typeof getAuthSession>>,
  ) {
    if (!session?.user || googlePopupRef.current !== popup) return false;
    if (googlePopupPollRef.current !== null) {
      window.clearInterval(googlePopupPollRef.current);
      googlePopupPollRef.current = null;
    }
    if (googlePopupMessageRef.current) {
      window.removeEventListener("message", googlePopupMessageRef.current);
      googlePopupMessageRef.current = null;
    }
    googlePopupChannelRef.current?.close();
    googlePopupChannelRef.current = null;
    googlePopupRef.current = null;
    popup.close();
    await adoptAuthSession(queryClient, session);
    handleOpenChange(false);
    return true;
  }

  function continueWithGoogle() {
    if (!googleReady) return;
    const popupId = createGoogleOAuthPopupId();
    const returnTo = new URL(window.location.href);
    returnTo.searchParams.set("google_popup", popupId);
    const parameters = new URLSearchParams({
      returnTo: returnTo.pathname + returnTo.search + returnTo.hash,
      origin: window.location.origin,
    });
    const popup = window.open(
      "",
      googleOAuthPopupName,
      "popup,width=500,height=640",
    );
    if (!popup) {
      setFeedback(
        "Your browser blocked the Google sign-in window. Allow pop-ups and try again.",
      );
      return;
    }

    googlePopupRef.current = popup;
    setGoogleOAuthPending(true);
    setFeedback("");

    const startedAt = Date.now();
    let checkingSession = false;
    const finishFromMessage = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (!data || typeof data !== "object") return;
      if (
        !("type" in data) ||
        !("id" in data) ||
        data.type !== googleOAuthPopupMessageType ||
        data.id !== popupId
      ) {
        return;
      }
      acknowledgeGoogleOAuthPopup(
        googlePopupChannelRef.current,
        event,
        popupId,
      );

      if (
        "result" in data &&
        (data.result === "google-failed" || data.result === "link-required")
      ) {
        if (googlePopupPollRef.current !== null) {
          window.clearInterval(googlePopupPollRef.current);
          googlePopupPollRef.current = null;
        }
        if (googlePopupMessageRef.current) {
          window.removeEventListener("message", googlePopupMessageRef.current);
          googlePopupMessageRef.current = null;
        }
        googlePopupChannelRef.current?.close();
        googlePopupChannelRef.current = null;
        googlePopupRef.current = null;
        popup.close();
        setGoogleOAuthPending(false);
        setFeedback(
          data.result === "link-required"
            ? "This Google account matches an existing sign-in. Sign in with that method before linking Google."
            : "Google sign-in could not be completed. Please try again.",
        );
        return;
      }

      if (!("result" in data) || data.result !== "complete" || checkingSession)
        return;
      checkingSession = true;
      void getAuthSession()
        .then(async (session) => {
          if (!(await finishGoogleOAuth(popup, session))) {
            throw new ApiError(
              502,
              "oauth_session_unavailable",
              "Google sign-in returned, but this tab could not confirm the session.",
            );
          }
        })
        .catch((error: unknown) => {
          if (googlePopupRef.current !== popup) return;
          if (googlePopupPollRef.current !== null) {
            window.clearInterval(googlePopupPollRef.current);
            googlePopupPollRef.current = null;
          }
          if (googlePopupMessageRef.current) {
            window.removeEventListener(
              "message",
              googlePopupMessageRef.current,
            );
            googlePopupMessageRef.current = null;
          }
          googlePopupChannelRef.current?.close();
          googlePopupChannelRef.current = null;
          googlePopupRef.current = null;
          popup.close();
          setGoogleOAuthPending(false);
          setFeedback(readableError(error));
        })
        .finally(() => {
          checkingSession = false;
        });
    };

    const handlePopupMessage = (event: MessageEvent<unknown>) => {
      if (event.origin !== window.location.origin || event.source !== popup) {
        return;
      }
      finishFromMessage(event);
    };
    googlePopupMessageRef.current = handlePopupMessage;
    window.addEventListener("message", handlePopupMessage);

    if (typeof BroadcastChannel === "function") {
      const channel = new BroadcastChannel(googleOAuthPopupChannelName);
      channel.onmessage = finishFromMessage;
      googlePopupChannelRef.current = channel;
    }

    googlePopupPollRef.current = window.setInterval(() => {
      if (googlePopupRef.current !== popup) return;
      const manuallyClosed = popup.closed;
      const timedOut = Date.now() - startedAt > 9 * 60 * 1000;
      if (timedOut) {
        if (googlePopupPollRef.current !== null) {
          window.clearInterval(googlePopupPollRef.current);
          googlePopupPollRef.current = null;
        }
        if (googlePopupMessageRef.current) {
          window.removeEventListener("message", googlePopupMessageRef.current);
          googlePopupMessageRef.current = null;
        }
        googlePopupChannelRef.current?.close();
        googlePopupChannelRef.current = null;
        googlePopupRef.current = null;
        popup.close();
        setGoogleOAuthPending(false);
        setFeedback("Google sign-in timed out. Please try again.");
        return;
      }
      if (manuallyClosed && !checkingSession) {
        // Popup closure and the completion handoff can race (and COOP can
        // sever opener messaging). Reconcile once against the cookie session
        // before presenting a cancellation error.
        checkingSession = true;
        void getAuthSession()
          .then(async (session) => {
            if (await finishGoogleOAuth(popup, session)) return;
            if (googlePopupRef.current !== popup) return;
            googlePopupRef.current = null;
            setGoogleOAuthPending(false);
            setFeedback("Google sign-in window was closed. Please try again.");
          })
          .catch(() => {
            if (googlePopupRef.current !== popup) return;
            googlePopupRef.current = null;
            setGoogleOAuthPending(false);
            setFeedback("Google sign-in window was closed. Please try again.");
          })
          .finally(() => {
            checkingSession = false;
          });
      }
    }, 1000);

    popup.location.href = `${apiBaseUrl}/api/v1/auth/google/authorize?${parameters.toString()}`;
  }

  const busy =
    emailCodeMutation.isPending ||
    verifyEmailMutation.isPending ||
    googleSignInMutation.isPending;

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[100] bg-black/75 backdrop-blur-[3px]" />
        <Dialog.Content
          aria-modal="true"
          aria-describedby="auth-dialog-description"
          className="fixed left-1/2 top-1/2 z-[101] max-h-[calc(100dvh-2rem)] w-[min(100%-2rem,410px)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-border bg-background p-6 shadow-2xl shadow-black/40 outline-none sm:p-8"
        >
          <Dialog.Close asChild>
            <button
              type="button"
              aria-label="Close sign-in dialog"
              className="absolute right-4 top-4 grid size-9 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-surface hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <X size={18} />
            </button>
          </Dialog.Close>

          {step === "email" ? (
            <>
              <div className="mb-6 flex items-center gap-2.5">
                <BrandLogo
                  variant={appName === "Vyasen" ? "horizontal" : "symbol"}
                  alt={appName === "Vyasen" ? undefined : ""}
                  className={
                    appName === "Vyasen"
                      ? "h-8 w-auto max-w-36"
                      : "size-9 shrink-0"
                  }
                />
                {appName !== "Vyasen" && (
                  <span className="text-lg font-bold tracking-tight">
                    {appName}
                  </span>
                )}
              </div>
              <Dialog.Title className="text-xl font-semibold tracking-tight">
                Welcome to {appName}
              </Dialog.Title>
              <Dialog.Description
                id="auth-dialog-description"
                className="mt-1 text-sm text-muted-foreground"
              >
                Log in or sign up to continue
              </Dialog.Description>

              <div className="mt-6 space-y-4">
                <Button
                  type="button"
                  variant="outline"
                  className="h-11 w-full border-border bg-surface font-medium hover:bg-muted"
                  disabled={!googleReady || busy || googleOAuthPending}
                  aria-busy={
                    googleSignInMutation.isPending || googleOAuthPending
                  }
                  onClick={continueWithGoogle}
                >
                  <GoogleMark />
                  {googleOAuthPending
                    ? "Waiting for Google..."
                    : "Continue with Google"}
                </Button>
                {googleNonceQuery.data?.clientId === null && (
                  <p className="text-center text-xs text-muted-foreground">
                    Google sign-in is not configured.
                  </p>
                )}

                <div className="flex items-center gap-3" aria-hidden="true">
                  <span className="h-px flex-1 bg-border" />
                  <span className="text-xs text-muted-foreground">or</span>
                  <span className="h-px flex-1 bg-border" />
                </div>

                <IdentityForm onSuccess={() => handleOpenChange(false)} />
                <form
                  className="space-y-3"
                  noValidate
                  onSubmit={emailForm.handleSubmit(submitEmail)}
                >
                  <label
                    htmlFor="auth-email"
                    className="block text-xs font-medium"
                  >
                    Email
                  </label>
                  <input
                    id="auth-email"
                    type="email"
                    autoComplete="email"
                    placeholder="you@example.com"
                    aria-invalid={Boolean(emailForm.formState.errors.email)}
                    aria-describedby={
                      emailForm.formState.errors.email
                        ? "auth-email-error"
                        : undefined
                    }
                    {...emailForm.register("email")}
                    className="h-11 w-full rounded-xl border border-border bg-surface px-3 text-sm outline-none transition focus:border-accent focus:ring-2 focus:ring-accent/20 aria-[invalid=true]:border-rose-500"
                  />
                  {emailForm.formState.errors.email && (
                    <p
                      id="auth-email-error"
                      role="alert"
                      className="text-xs text-rose-400"
                    >
                      {emailForm.formState.errors.email.message}
                    </p>
                  )}
                  <Button
                    type="submit"
                    className="h-11 w-full"
                    disabled={busy}
                    aria-busy={emailCodeMutation.isPending}
                  >
                    {emailCodeMutation.isPending
                      ? "Sending code..."
                      : "Continue with email"}
                    {!emailCodeMutation.isPending && <ArrowRight size={16} />}
                  </Button>
                </form>
              </div>
              <p className="mt-3 text-center text-xs text-muted-foreground">
                We&apos;ll email you a one-time code. No password needed.
              </p>
            </>
          ) : (
            <>
              <div className="mb-5 grid grid-cols-3 items-center">
                <button
                  type="button"
                  aria-label="Back to email entry"
                  onClick={() => {
                    setFeedback("");
                    codeForm.reset();
                    setStep("email");
                  }}
                  className="grid size-9 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-surface hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <ArrowLeft size={19} />
                </button>
                <span className="grid size-12 place-items-center rounded-2xl border border-accent/20 bg-accent/10 text-accent">
                  <Mail size={22} />
                </span>
                <span aria-hidden="true" />
              </div>
              <div className="text-center">
                <Dialog.Title className="text-2xl font-semibold tracking-tight">
                  Check your email
                </Dialog.Title>
                <Dialog.Description
                  id="auth-dialog-description"
                  className="mt-2 text-sm leading-6 text-muted-foreground"
                >
                  Enter the 6-digit code for
                  <span className="block font-medium text-foreground">
                    {maskEmail(email)}
                  </span>
                </Dialog.Description>
              </div>

              <form
                className="mt-6"
                noValidate
                onSubmit={codeForm.handleSubmit(submitCode)}
              >
                <div className="relative mx-auto grid max-w-85 grid-cols-6 gap-2 rounded-xl focus-within:ring-1 focus-within:ring-accent p-2">
                  {Array.from({ length: 6 }, (_, index) => (
                    <span
                      key={index}
                      aria-hidden="true"
                      className={`grid aspect-[0.82] place-items-center rounded-xl border bg-surface text-xl font-semibold transition-colors ${
                        code[index]
                          ? "border-accent text-foreground"
                          : "border-border text-transparent"
                      }`}
                    >
                      {code[index] ?? "0"}
                    </span>
                  ))}
                  <input
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    aria-label="6-digit verification code"
                    aria-invalid={Boolean(codeForm.formState.errors.code)}
                    maxLength={6}
                    value={code}
                    onChange={(event) => {
                      const digits = event.currentTarget.value
                        .replace(/\D/g, "")
                        .slice(0, 6);
                      setCode(digits);
                      codeForm.setValue("code", digits, {
                        shouldValidate: codeForm.formState.isSubmitted,
                      });
                    }}
                    onPaste={(event) => {
                      const digits = event.clipboardData
                        .getData("text")
                        .replace(/\D/g, "")
                        .slice(0, 6);
                      if (!digits) return;
                      event.preventDefault();
                      setCode(digits);
                      codeForm.setValue("code", digits, {
                        shouldValidate: codeForm.formState.isSubmitted,
                      });
                    }}
                    className="absolute inset-0 z-10 h-full w-full cursor-text opacity-0 focus-visible:outline-none"
                  />
                </div>
                {codeForm.formState.errors.code && (
                  <p
                    role="alert"
                    className="mt-2 text-center text-xs text-rose-400"
                  >
                    {codeForm.formState.errors.code.message}
                  </p>
                )}
                <Button
                  type="submit"
                  className="mt-5 h-12 w-full"
                  disabled={busy}
                  aria-busy={verifyEmailMutation.isPending}
                >
                  {verifyEmailMutation.isPending ? "Verifying..." : "Verify"}
                  {!verifyEmailMutation.isPending && <ArrowRight size={17} />}
                </Button>
              </form>

              <p className="mt-5 text-center text-sm text-muted-foreground">
                {resendSeconds > 0 ? (
                  <>
                    Didn&apos;t get it? Resend in{" "}
                    <span className="tabular-nums">
                      {Math.floor(resendSeconds / 60)}:
                      {String(resendSeconds % 60).padStart(2, "0")}
                    </span>
                  </>
                ) : (
                  <>
                    Didn&apos;t get it?{" "}
                    <button
                      type="button"
                      onClick={resendCode}
                      disabled={emailCodeMutation.isPending}
                      className="font-medium text-accent underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      {emailCodeMutation.isPending
                        ? "Sending..."
                        : "Resend code"}
                    </button>
                  </>
                )}
              </p>
              <button
                type="button"
                onClick={() => {
                  setFeedback("");
                  codeForm.reset();
                  setStep("email");
                }}
                className="mt-3 flex w-full items-center justify-center gap-1 text-sm font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                Use a different email
              </button>
            </>
          )}

          {feedback && (
            <p
              role="status"
              aria-live="polite"
              className="mt-4 rounded-lg border border-accent/20 bg-accent/5 px-3 py-2 text-center text-xs leading-5 text-muted-foreground"
            >
              {feedback}
            </p>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
