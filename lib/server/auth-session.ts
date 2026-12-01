import { createHash } from "node:crypto";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import type { AuthUser } from "@/lib/auth";
import { applyBackendCompatibilityHeaders, buildBackendUrl } from "@/lib/server/backend-config";

const ACCESS_COOKIE = "twinstr_access_token";
const REFRESH_COOKIE = "twinstr_refresh_token";
const LEGACY_ACCESS_COOKIE = "commandctr_access_token";
const LEGACY_REFRESH_COOKIE = "commandctr_refresh_token";
const ACCESS_MAX_AGE_SECONDS = 15 * 60;
const REFRESH_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const AUTH_TIMEOUT_MS = 8000;
const VALIDATION_TTL_MS = 10_000;
const MAX_AUTH_ENTRIES = 512;

type ApiSuccessResponse<T> = { success: true; message: string; data: T };
type ApiErrorResponse = { success: false; message: string; errors?: unknown };
type BackendAuthResponse = { user: AuthUser; accessToken: string; refreshToken: string };
type RefreshResponse = { accessToken: string };
type CookieTarget = Pick<NextResponse, "cookies">;
type CookieStore = Awaited<ReturnType<typeof cookies>>;
type ValidationResult = { user: AuthUser | null; status: number };

const validatedUsers = new Map<string, { user: AuthUser; expiresAt: number }>();
const validationRequests = new Map<string, Promise<ValidationResult>>();
const refreshRequests = new Map<string, Promise<string | null>>();
const tokenKey = (token: string) => createHash("sha256").update(token).digest("hex");

export type SessionResult = {
  user: AuthUser | null;
  accessToken: string | null;
  refreshed: boolean;
};
export type AuthTokens = { accessToken: string | null; refreshToken: string | null };

export class TransientAuthError extends Error {
  constructor(
    public readonly status = 503,
    public readonly retryAfter: string | null = null,
  ) {
    super("Unable to verify your session right now. Please try again.");
    this.name = "TransientAuthError";
  }
}

export const authResponseHeaders = (source?: { headers: Headers }) => {
  const headers = new Headers({ "Cache-Control": "no-store" });
  const retryAfter = source?.headers.get("Retry-After");
  if (retryAfter) headers.set("Retry-After", retryAfter);
  return headers;
};

export const createTransientAuthResponse = (error: TransientAuthError) => {
  const headers = authResponseHeaders();
  if (error.retryAfter) headers.set("Retry-After", error.retryAfter);
  return NextResponse.json(
    { success: false, message: error.message, detail: error.message },
    { status: error.status, headers },
  );
};

const unavailable = (response: Response) => new TransientAuthError(
  response.status === 429 || response.status === 408 || response.status >= 500 ? response.status : 502,
  response.headers.get("Retry-After"),
);
const isProduction = process.env.NODE_ENV === "production";
const cookieOptions = (maxAge: number) => ({
  httpOnly: true,
  sameSite: "lax" as const,
  secure: isProduction,
  path: "/",
  maxAge,
});
const clearSessionCookies = (target: CookieTarget) => {
  for (const name of [ACCESS_COOKIE, REFRESH_COOKIE, LEGACY_ACCESS_COOKIE, LEGACY_REFRESH_COOKIE]) {
    target.cookies.set(name, "", cookieOptions(0));
  }
};
const setSessionCookies = (target: CookieTarget, tokens: { accessToken: string; refreshToken?: string }) => {
  target.cookies.set(ACCESS_COOKIE, tokens.accessToken, cookieOptions(ACCESS_MAX_AGE_SECONDS));
  if (tokens.refreshToken) {
    target.cookies.set(REFRESH_COOKIE, tokens.refreshToken, cookieOptions(REFRESH_MAX_AGE_SECONDS));
  }
};

export const createBackendResponse = async <T>(path: string, init?: RequestInit) => {
  const timeout = AbortSignal.timeout(AUTH_TIMEOUT_MS);
  try {
    const headers = applyBackendCompatibilityHeaders(new Headers(init?.headers));
    const response = await fetch(buildBackendUrl(path), {
      ...init,
      headers,
      signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      cache: "no-store",
    });
    const payload = (await response.json().catch(() => null)) as ApiSuccessResponse<T> | ApiErrorResponse | null;
    if (timeout.aborted) throw new Error("Auth request timed out");
    return { response, payload };
  } catch {
    const payload: ApiErrorResponse = {
      success: false,
      message: timeout.aborted ? "Authentication service timed out. Please try again." : "Authentication service is unavailable. Please try again.",
    };
    return {
      response: new Response(JSON.stringify(payload), {
        status: timeout.aborted ? 504 : 503,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      }),
      payload,
    };
  }
};

export const getAuthTokensFromCookies = async (cookieStore?: CookieStore): Promise<AuthTokens> => {
  const store = cookieStore ?? (await cookies());
  return {
    accessToken: store.get(ACCESS_COOKIE)?.value || store.get(LEGACY_ACCESS_COOKIE)?.value || null,
    refreshToken: store.get(REFRESH_COOKIE)?.value || store.get(LEGACY_REFRESH_COOKIE)?.value || null,
  };
};

export const invalidateSessionToken = (token: string | null) => {
  if (token) validatedUsers.delete(tokenKey(token));
};

const validationExpiry = (token: string) => {
  const expiresAt = Date.now() + VALIDATION_TTL_MS;
  try {
    // The backend already verified this token. Read exp only to shorten the cache lifetime.
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    return typeof claims.exp === "number" ? Math.min(expiresAt, claims.exp * 1000) : expiresAt;
  } catch {
    return expiresAt;
  }
};

const validateAccessToken = async (token: string): Promise<ValidationResult> => {
  const key = tokenKey(token);
  const cached = validatedUsers.get(key);
  if (cached && cached.expiresAt > Date.now()) return { user: cached.user, status: 200 };
  validatedUsers.delete(key);
  const existing = validationRequests.get(key);
  if (existing) return existing;
  if (validationRequests.size >= MAX_AUTH_ENTRIES) throw new TransientAuthError();

  const request = (async (): Promise<ValidationResult> => {
    const { response, payload } = await createBackendResponse<AuthUser>("/auth/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.status === 401 || response.status === 403) return { user: null, status: response.status };
    if (!response.ok || !payload?.success) throw unavailable(response);
    const user = payload.data;
    if (user?.status === "blocked") return { user: null, status: 403 };
    if (!user?.id || user.status !== "active" || !["user", "admin", "super_admin"].includes(user.role)) {
      throw unavailable(response);
    }
    for (const [entryKey, entry] of validatedUsers) {
      if (entry.expiresAt <= Date.now()) validatedUsers.delete(entryKey);
    }
    if (validatedUsers.size >= MAX_AUTH_ENTRIES) {
      validatedUsers.delete(validatedUsers.keys().next().value!);
    }
    validatedUsers.set(key, { user, expiresAt: validationExpiry(token) });
    return { user, status: 200 };
  })();
  validationRequests.set(key, request);
  try {
    return await request;
  } finally {
    validationRequests.delete(key);
  }
};

export const refreshAccessToken = async (refreshToken: string | null): Promise<string | null> => {
  if (!refreshToken) return null;
  const key = tokenKey(refreshToken);
  const existing = refreshRequests.get(key);
  if (existing) return existing;
  if (refreshRequests.size >= MAX_AUTH_ENTRIES) throw new TransientAuthError();
  const request = (async () => {
    const { response, payload } = await createBackendResponse<RefreshResponse>("/auth/refresh-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken }),
    });
    if (response.status === 401 || response.status === 403) return null;
    if (!response.ok || !payload?.success || !payload.data?.accessToken) throw unavailable(response);
    return payload.data.accessToken;
  })();
  refreshRequests.set(key, request);
  try {
    return await request;
  } finally {
    refreshRequests.delete(key);
  }
};

export const getSessionFromCookies = async (cookieStore?: CookieStore): Promise<SessionResult> => {
  const { accessToken, refreshToken } = await getAuthTokensFromCookies(cookieStore);
  const missing: SessionResult = { user: null, accessToken: null, refreshed: false };
  if (accessToken) {
    const current = await validateAccessToken(accessToken);
    if (current.user) return { user: current.user, accessToken, refreshed: false };
    // /me has no role restriction: 403 means the account cannot authenticate.
    if (current.status !== 401) return missing;
  }
  const refreshed = await refreshAccessToken(refreshToken);
  if (!refreshed) return missing;
  const current = await validateAccessToken(refreshed);
  return current.user ? { user: current.user, accessToken: refreshed, refreshed: true } : missing;
};

export const createAuthSuccessResponse = (data: BackendAuthResponse) => {
  if (data?.user?.status === "blocked") {
    return NextResponse.json({ success: false, message: "Your account is blocked" }, { status: 403, headers: authResponseHeaders() });
  }
  if (!data?.user?.id || data.user.status !== "active" || !data.accessToken || !data.refreshToken) {
    return createTransientAuthResponse(new TransientAuthError(502));
  }
  const response = NextResponse.json(
    { success: true, message: "Authentication successful", data: { user: data.user } },
    { status: 200, headers: authResponseHeaders() },
  );
  setSessionCookies(response, data);
  return response;
};

export const createSessionResponse = async () => {
  let session: SessionResult;
  try {
    session = await getSessionFromCookies();
  } catch (error) {
    if (error instanceof TransientAuthError) return createTransientAuthResponse(error);
    throw error;
  }
  const response = NextResponse.json(
    {
      success: true,
      message: session.user ? "Session loaded" : "No active session",
      data: { authenticated: Boolean(session.user), user: session.user },
    },
    { status: 200, headers: authResponseHeaders() },
  );
  if (session.user && session.accessToken && session.refreshed) setSessionCookies(response, { accessToken: session.accessToken });
  if (!session.user) clearSessionCookies(response);
  return response;
};

export const createLogoutResponse = async () => {
  const tokens = await getAuthTokensFromCookies();
  invalidateSessionToken(tokens.accessToken);
  const response = NextResponse.json(
    { success: true, message: "Logout successful", data: { loggedOut: true } },
    { status: 200, headers: authResponseHeaders() },
  );
  clearSessionCookies(response);
  return response;
};

export const clearCookiesOnResponse = clearSessionCookies;
export const setCookiesOnResponse = setSessionCookies;
