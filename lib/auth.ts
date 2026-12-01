export type AuthUser = {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  role: "user" | "admin" | "super_admin";
  status: "active" | "blocked";
  createdAt: string;
  updatedAt: string;
};

export type AuthSession = {
  user: AuthUser;
};

type ApiSuccessResponse<T> = {
  success: true;
  message: string;
  data: T;
};

type ApiErrorResponse = {
  success: false;
  message: string;
  errors?: unknown;
};

const CLIENT_SESSION_STORAGE_KEY = "twinstr-merchant-auth";
const LEGACY_CLIENT_SESSION_STORAGE_KEY = "commandctr-merchant-auth";
export const AUTH_REQUIRED_MESSAGE = "Your session expired. Sign in again.";

const buildDefaultHeaders = (headers?: HeadersInit, body?: BodyInit | null): HeadersInit => {
  const normalizedHeaders = new Headers(headers);

  if (body != null && !normalizedHeaders.has("Content-Type")) {
    normalizedHeaders.set("Content-Type", "application/json");
  }

  return normalizedHeaders;
};

export class ApiClientError extends Error {
  details?: unknown;

  constructor(message: string, details?: unknown, public readonly status?: number, public readonly retryAfter: string | null = null) {
    super(message);
    this.name = "ApiClientError";
    this.details = details;
  }
}

export class TransientApiError extends ApiClientError {
  constructor(message: string, status = 503, retryAfter: string | null = null) {
    super(message, null, status, retryAfter);
    this.name = "TransientApiError";
  }
}

const responseError = (response: Response, payload: ApiErrorResponse | ApiSuccessResponse<unknown> | null) => {
  const message = payload?.message ?? "Request failed. Please try again.";
  if (response.status === 408 || response.status === 429 || response.status >= 500 || response.ok) {
    return new TransientApiError(message, response.ok ? 502 : response.status, response.headers.get("Retry-After"));
  }
  return new ApiClientError(message, payload && "errors" in payload ? payload.errors : null, response.status);
};

export const isAuthRequiredError = (error: unknown) =>
  error instanceof ApiClientError &&
  (error.status === 401 || error.message === AUTH_REQUIRED_MESSAGE || error.message === "Authentication is required.");

const parsePayload = async <T>(response: Response) => {
  return (await response.json().catch(() => null)) as ApiSuccessResponse<T> | ApiErrorResponse | null;
};

const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
  const headers = buildDefaultHeaders(init?.headers, init?.body);
  const timeout = AbortSignal.timeout(30_000);
  let response: Response;
  let payload: ApiSuccessResponse<T> | ApiErrorResponse | null;
  try {
    response = await fetch(path, {
      ...init,
      credentials: "same-origin",
      headers,
      cache: "no-store",
      signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
    payload = await parsePayload<T>(response);
    if (timeout.aborted) throw new Error("Auth request timed out");
  } catch {
    throw new TransientApiError("Authentication service is unavailable. Please try again.", timeout.aborted ? 504 : 503);
  }

  if (!response.ok || !payload?.success) {
    throw responseError(response, payload);
  }

  return payload.data;
};

export const authApi = {
  register(input: { firstName: string; lastName: string; email: string; password: string }) {
    return request<AuthSession>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  login(input: { email: string; password: string }) {
    return request<AuthSession>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  logout() {
    return request<{ loggedOut: true }>("/api/auth/logout", {
      method: "POST",
    });
  },

  async getSession() {
    const result = await request<{ authenticated: boolean; user: AuthUser | null }>("/api/auth/session");
    if (!result || typeof result.authenticated !== "boolean" ||
      (result.authenticated && (!result.user?.id || result.user.status !== "active"))) {
      throw new TransientApiError("Unable to verify your session. Please try again.", 502);
    }
    return result;
  },
};

export const authStorage = {
  key: CLIENT_SESSION_STORAGE_KEY,

  save(session: AuthSession) {
    try { window.localStorage.setItem(this.key, JSON.stringify(session)); } catch { /* Storage is optional. */ }
  },

  load(): AuthSession | null {
    const raw = window.localStorage.getItem(this.key) || window.localStorage.getItem(LEGACY_CLIENT_SESSION_STORAGE_KEY);
    if (!raw) {
      return null;
    }

    try {
      return JSON.parse(raw) as AuthSession;
    } catch {
      window.localStorage.removeItem(this.key);
      window.localStorage.removeItem(LEGACY_CLIENT_SESSION_STORAGE_KEY);
      return null;
    }
  },

  clear() {
    try {
      window.localStorage.removeItem(this.key);
      window.localStorage.removeItem(LEGACY_CLIENT_SESSION_STORAGE_KEY);
    } catch { /* Storage is optional. */ }
  },
};

export const clearStoredSession = () => {
  authStorage.clear();
};

const redirectToLogin = () => {
  if (typeof window !== "undefined" && window.location.pathname !== "/login") {
    window.location.assign("/login");
  }
};

export const requestWithAuth = async <T>(path: string, init?: RequestInit): Promise<T> => {
  const requestPath = `/api/backend${path.startsWith("/") ? path : `/${path}`}`;
  const headers = buildDefaultHeaders(init?.headers, init?.body);

  let response: Response;
  try {
    response = await fetch(requestPath, { ...init, credentials: "same-origin", headers });
  } catch {
    throw new TransientApiError("Backend service is unavailable. Please try again.");
  }

  const payload = await parsePayload<T>(response);

  if (response.status === 401 || (response.status === 403 && /account is blocked/i.test(payload?.message ?? ""))) {
    clearStoredSession();
    const message = payload?.message ?? AUTH_REQUIRED_MESSAGE;
    redirectToLogin();
    throw new ApiClientError(message === "Authentication is required." ? AUTH_REQUIRED_MESSAGE : message, null, response.status);
  }

  if (!response.ok || !payload?.success) {
    throw responseError(response, payload);
  }

  return payload.data;
};
