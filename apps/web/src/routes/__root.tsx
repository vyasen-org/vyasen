import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  createRootRoute,
  Outlet,
  useRouterState,
} from "@tanstack/react-router";
import { z } from "zod";

import {
  useAuthSessionQuery,
  useGoogleNonceQuery,
  useGoogleSignInMutation,
} from "@/services/auth";
import {
  isGoogleOAuthPopup,
  publishGoogleOAuthPopupResult,
} from "@/services/auth/google-oauth-popup";

const AuthModal = lazy(() =>
  import("@/components/auth/auth-modal").then((module) => ({
    default: module.AuthModal,
  })),
);

export const Route = createRootRoute({
  validateSearch: z
    .object({
      login: z.literal(1).optional(),
    })
    .passthrough(),
  component: RootLayout,
});

function RootLayout() {
  const searchString = useRouterState({
    select: (state) => state.location.searchStr,
  });
  const currentLocation = useRouterState({
    select: (state) => ({
      hash: state.location.hash,
      pathname: state.location.pathname,
    }),
  });
  const searchParams = new URLSearchParams(searchString);
  const navigate = Route.useNavigate();
  const authSessionQuery = useAuthSessionQuery();
  const authenticated = Boolean(authSessionQuery.data?.user);
  const loginRequested = searchParams.get("login") === "1";
  const popupMode = Boolean(searchParams.get("google_popup"));
  const loginOpen = loginRequested && !authenticated && !popupMode;
  const autoOneTapAttempted = useRef(false);
  // Track whether we have already attempted Google One Tap as state so the
  // value participates in the render cycle without reading a ref during render
  // (react-hooks/refs). The ref is kept as the write target inside the effect
  // to avoid a double-render on the frame the tap fires.
  const [autoOneTapDone, setAutoOneTapDone] = useState(false);
  const autoOneTapEnabled =
    authSessionQuery.isSuccess &&
    !authenticated &&
    !loginRequested &&
    !autoOneTapDone;
  const googleNonceQuery = useGoogleNonceQuery(autoOneTapEnabled);
  const googleSignInMutation = useGoogleSignInMutation();
  const submitOneTapCredential = googleSignInMutation.mutate;
  const authResult = searchParams.get("auth");
  const notice =
    authResult === "link-required"
      ? "This Google account matches an existing sign-in. Sign in with that method before linking Google."
      : authResult === "google-failed" || authResult === "one-tap-failed"
        ? "Google sign-in could not be completed. Please try again."
        : undefined;

  useEffect(() => {
    if (!authenticated || (!loginRequested && !authResult)) return;
    void navigate({
      to: currentLocation.pathname,
      search: (previous) => ({
        ...previous,
        login: undefined,
        auth: undefined,
      }),
      hash: currentLocation.hash,
      replace: true,
    });
  }, [
    authResult,
    authenticated,
    currentLocation.hash,
    currentLocation.pathname,
    loginRequested,
    navigate,
  ]);

  useEffect(() => {
    const popupId = isGoogleOAuthPopup();
    if (!popupId) return;

    if (authResult === "complete" && authenticated) {
      void publishGoogleOAuthPopupResult(popupId, "complete").then(
        (acknowledged) => {
          if (acknowledged) window.close();
        },
      );
    } else if (
      authResult === "google-failed" ||
      authResult === "link-required"
    ) {
      void publishGoogleOAuthPopupResult(popupId, authResult).then(
        (acknowledged) => {
          if (acknowledged) window.close();
        },
      );
    }
  }, [authResult, authenticated]);

  useEffect(() => {
    if (loginRequested) {
      autoOneTapAttempted.current = true;
      setAutoOneTapDone(true);
      return;
    }

    const clientId = googleNonceQuery.data?.clientId;
    const nonce = googleNonceQuery.data?.nonce;
    if (
      !authSessionQuery.isSuccess ||
      authenticated ||
      !clientId ||
      !nonce ||
      autoOneTapAttempted.current
    ) {
      return;
    }

    let active = true;
    let submitted = false;
    const initializeGoogle = () => {
      if (!active || !window.google) return;
      autoOneTapAttempted.current = true;
      window.google.accounts.id.initialize({
        client_id: clientId,
        nonce,
        callback: (response) => {
          if (!active || submitted) return;
          submitted = true;
          submitOneTapCredential(
            { credential: response.credential },
            {
              onError: () => {
                void navigate({
                  to: currentLocation.pathname,
                  search: (previous) => ({
                    ...previous,
                    login: 1,
                    auth: "one-tap-failed",
                  }),
                  hash: currentLocation.hash,
                  replace: true,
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
    }

    return () => {
      active = false;
      script?.removeEventListener("load", initializeGoogle);
      // A subsequent modal-owned One Tap flow can initialize GIS while this
      // homepage prompt is still visible. Dismiss the old prompt as ownership
      // moves, while leaving the modal flow free to initialize its own nonce.
      window.google?.accounts?.id?.cancel?.();
    };
  }, [
    authSessionQuery.isSuccess,
    authenticated,
    currentLocation.hash,
    currentLocation.pathname,
    googleNonceQuery.data,
    submitOneTapCredential,
    loginRequested,
    navigate,
  ]);

  // Cancel any outstanding Google prompt as soon as the authoritative session
  // changes. This also prevents a prompt surviving React's unmount cleanup.
  useEffect(() => {
    if (authenticated) window.google?.accounts?.id?.cancel?.();
  }, [authenticated]);

  const handleAuthModalOpenChange = useCallback(
    (open: boolean) => {
      if (!open) {
        void navigate({
          to: currentLocation.pathname,
          search: (previous) => ({
            ...previous,
            login: undefined,
            auth: undefined,
          }),
          hash: currentLocation.hash,
          replace: true,
        });
      }
    },
    [currentLocation.hash, currentLocation.pathname, navigate],
  );

  return (
    <>
      {popupMode ? (
        <main className="grid min-h-screen place-items-center p-6 text-center">
          <p role="status" className="text-sm text-muted-foreground">
            {authenticated
              ? "Google sign-in complete. This window will close shortly."
              : "Completing Google sign-in…"}
          </p>
        </main>
      ) : (
        <Outlet />
      )}
      <Suspense fallback={null}>
        <AuthModal
          open={loginOpen}
          suppressOneTap={authResult === "one-tap-failed"}
          notice={notice}
          onOpenChange={handleAuthModalOpenChange}
        />
      </Suspense>
    </>
  );
}
