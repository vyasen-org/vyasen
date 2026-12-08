import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { Migrator } from "kysely";
import type { AppConfig } from "../../config";
import { AppError } from "../../errors";
import { createDatabase } from "@vyasen/database";
import { PlatformMigrationProvider } from "@vyasen/database/migrations";
import {
  createOAuthState,
  createSessionToken,
  hashSessionToken,
  EmailProvider,
} from "./auth.provider";
import { AuthService } from "./auth.service";
import { createAuthRepository, type SessionMetadata } from "./auth.repository";

const testDatabaseUrl = process.env.AUTH_TEST_DATABASE_URL;
const testConfig: AppConfig = {
  appName: "Vyasen",
  apiHost: "127.0.0.1",
  apiPort: 4000,
  apiPublicOrigin: "http://localhost:4000",
  authCodeHashSecret: "test-code-secret-value-longer-than-32-characters",
  authRateLimitSecret: "test-rate-secret-value-longer-than-32-characters",
  authStateSecret: "test-state-secret-value-longer-than-32-characters",
  databaseUrl:
    testDatabaseUrl ?? "postgres://test:test@127.0.0.1:5432/vyasen_auth_test",
  googleClientId: null,
  googleClientSecret: null,
  googleRedirectUri: "http://localhost:4000/api/v1/auth/google/callback",
  nodeEnv: "test",
  oauthStateCookieName: "vyasen_google_oauth",
  sessionCookieDomain: undefined,
  sessionCookieName: "vyasen_session",
  sessionCookieSameSite: "lax",
  sessionCookieSecure: false,
  smtp: null,
  sms: null,
  trustProxy: false,
  webOrigins: ["http://localhost:3000"],
};

test("Google OAuth returns to the initiating configured frontend origin", () => {
  const origins = ["https://vyasen.com", "https://www.vyasen.com"];
  const service = new AuthService({
    db: {} as never,
    config: { ...testConfig, webOrigins: origins },
    emailProvider: new CapturingEmailProvider(),
    googleProvider: null,
  });
  const state = {
    state: "oauth-state",
    nonce: "oauth-nonce",
    codeVerifier: "pkce-verifier",
    expiresAt: Date.now() + 60_000,
    returnTo: "/?login=1&google_popup=attempt-id",
    webOrigin: origins[1],
  };
  const cookie = createOAuthState(state, testConfig.authStateSecret);

  assert.deepEqual(service.googleOAuthReturnTo(cookie), {
    returnTo: state.returnTo,
    webOrigin: origins[1],
  });

  const forgedOriginCookie = createOAuthState(
    { ...state, webOrigin: "https://untrusted.example" },
    testConfig.authStateSecret,
  );
  assert.deepEqual(service.googleOAuthReturnTo(forgedOriginCookie), {
    returnTo: state.returnTo,
    webOrigin: origins[0],
  });
});

class CapturingEmailProvider extends EmailProvider {
  readonly codes: string[] = [];

  constructor() {
    super(null);
  }

  override async sendSignInCode(
    _email: string,
    code: string,
    _expiresInMinutes: number,
  ) {
    this.codes.push(code);
  }
}

test(
  "email verification is single-use under concurrency and new sessions stay capped at five",
  { skip: !testDatabaseUrl },
  async () => {
    if (!testDatabaseUrl) return;
    const url = new URL(testDatabaseUrl);
    if (
      !["127.0.0.1", "localhost", "::1"].includes(url.hostname) ||
      url.pathname !== "/vyasen_auth_test"
    ) {
      throw new Error(
        "AUTH_TEST_DATABASE_URL must point to the local vyasen_auth_test database.",
      );
    }

    const db = createDatabase(testDatabaseUrl);
    try {
      const migrationsFolder = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../../../../packages/database/src/migrations",
      );
      const migrator = new Migrator({
        db,
        provider: new PlatformMigrationProvider(migrationsFolder),
      });
      const migration = await migrator.migrateToLatest();
      if (migration.error) throw migration.error;

      await db.deleteFrom("auth_challenges").execute();
      await db.deleteFrom("auth_rate_limits").execute();
      await db.deleteFrom("auth_nonces").execute();
      await db.deleteFrom("user_contacts").execute();
      await db.deleteFrom("auth_identities").execute();
      await db.deleteFrom("personal_profiles").execute();
      await db.deleteFrom("users").execute();

      const emailProvider = new CapturingEmailProvider();
      const service = new AuthService({
        db,
        config: testConfig,
        emailProvider,
        googleProvider: null,
      });
      const email = "auth-flow@example.test";
      const challenge = await service.requestEmailCode(email, "127.0.0.1");
      const code = emailProvider.codes[0];
      assert.match(code, /^\d{6}$/);

      const metadata: SessionMetadata = {
        ipAddress: "127.0.0.1",
        userAgent: "Test browser",
        deviceName: "Test browser",
        deviceType: "desktop",
        browser: "Test",
        os: "Test OS",
      };
      const verify = () =>
        service.verifyEmailCode(challenge.challengeId, email, code, metadata);
      const attempts = await Promise.allSettled([verify(), verify()]);
      const successful = attempts.filter(
        (attempt) => attempt.status === "fulfilled",
      );
      const rejected = attempts.filter(
        (attempt) => attempt.status === "rejected",
      );

      assert.equal(successful.length, 1);
      assert.equal(rejected.length, 1);
      assert.ok(
        rejected[0].status === "rejected" &&
          rejected[0].reason instanceof AppError &&
          rejected[0].reason.code === "invalid_verification_code",
      );

      const identity = await db
        .selectFrom("auth_identities")
        .select(["user_id", "provider", "provider_subject", "verified_at"])
        .where("provider", "=", "email")
        .where("provider_subject", "=", email)
        .executeTakeFirstOrThrow();
      assert.equal(identity.verified_at instanceof Date, true);

      const user = await db
        .selectFrom("users")
        .select(["id", "status", "last_login_at"])
        .where("id", "=", identity.user_id)
        .executeTakeFirstOrThrow();
      assert.equal(user.last_login_at instanceof Date, true);

      const firstSession = await db
        .selectFrom("sessions")
        .select("id")
        .where("user_id", "=", user.id)
        .executeTakeFirstOrThrow();

      await Promise.all(
        Array.from({ length: 6 }, async (_, index) => {
          const now = new Date(Date.now() + index * 1000);
          await db.transaction().execute(async (trx) => {
            await createAuthRepository(trx).createSession(trx, {
              userId: user.id,
              tokenHash: hashSessionToken(createSessionToken()),
              metadata,
              now,
              expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
            });
          });
        }),
      );

      const activeSessions = await db
        .selectFrom("sessions")
        .select("id")
        .where("user_id", "=", user.id)
        .where("revoked_at", "is", null)
        .where("expires_at", ">", new Date())
        .execute();
      const originalSession = await db
        .selectFrom("sessions")
        .select("revoked_at")
        .where("id", "=", firstSession.id)
        .executeTakeFirstOrThrow();

      assert.equal(activeSessions.length, 5);
      const capEvents = await db
        .selectFrom("auth_security_events")
        .select("id")
        .where("event_type", "=", "sessions_revoked_limit")
        .execute();
      assert.ok(capEvents.length > 0);
      await Promise.all(
        activeSessions.map((session) =>
          service.revokeSession(user.id, session.id),
        ),
      );
      assert.equal(
        (
          await db
            .selectFrom("sessions")
            .select("id")
            .where("user_id", "=", user.id)
            .where("revoked_at", "is", null)
            .execute()
        ).length,
        0,
      );
      assert.ok(originalSession.revoked_at instanceof Date);
    } finally {
      await db.destroy();
    }
  },
);
