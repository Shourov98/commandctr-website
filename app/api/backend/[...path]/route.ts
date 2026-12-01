import { NextResponse } from "next/server";

import {
  clearCookiesOnResponse,
  createTransientAuthResponse,
  getAuthTokensFromCookies,
  invalidateSessionToken,
  refreshAccessToken,
  setCookiesOnResponse,
  TransientAuthError,
} from "@/lib/server/auth-session";
import { applyBackendCompatibilityHeaders, getBackendApiBaseUrl } from "@/lib/server/backend-config";

const HOP_BY_HOP_HEADERS = new Set(["connection", "content-length", "cookie", "host", "transfer-encoding"]);
const RESPONSE_HEADERS_TO_STRIP = new Set(["content-encoding", "content-length", "transfer-encoding", "set-cookie"]);

const unauthorizedResponse = () => {
  const response = NextResponse.json(
    { success: false, message: "Authentication is required." },
    { status: 401, headers: { "Cache-Control": "no-store" } },
  );
  clearCookiesOnResponse(response);
  return response;
};

async function proxyRequest(request: Request, params: Promise<{ path: string[] }>) {
  const { path } = await params;
  const pathname = `/${path.join("/")}`;
  const search = new URL(request.url).search;
  const rawBody = request.method === "GET" || request.method === "HEAD" ? undefined : Buffer.from(await request.arrayBuffer());
  const body = rawBody && rawBody.length > 0 ? rawBody : undefined;
  const tokens = await getAuthTokensFromCookies();
  if (!tokens.accessToken && !tokens.refreshToken) return unauthorizedResponse();

  const headers = new Headers();
  request.headers.forEach((value, key) => {
    if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) headers.set(key, value);
  });
  if (!body) headers.delete("content-type");
  let backendBaseUrl: string;
  try {
    backendBaseUrl = getBackendApiBaseUrl();
  } catch {
    return NextResponse.json(
      { success: false, message: "Backend API base URL is not configured." },
      { status: 503 },
    );
  }
  applyBackendCompatibilityHeaders(headers);
  let accessToken = tokens.accessToken;
  let refreshed = false;
  const sendUpstream = (token: string) => {
    headers.set("Authorization", `Bearer ${token}`);
    return fetch(`${backendBaseUrl}${pathname}${search}`, {
      method: request.method,
      headers,
      body,
      cache: "no-store",
      redirect: "manual",
      signal: request.signal,
    });
  };

  let upstream: Response;
  try {
    if (!accessToken) {
      accessToken = await refreshAccessToken(tokens.refreshToken);
      if (!accessToken) return unauthorizedResponse();
      refreshed = true;
    }
    upstream = await sendUpstream(accessToken);
    if (upstream.status === 401) {
      invalidateSessionToken(accessToken);
      if (!refreshed && tokens.refreshToken) {
        const nextAccessToken = await refreshAccessToken(tokens.refreshToken);
        if (!nextAccessToken) return unauthorizedResponse();
        await upstream.body?.cancel();
        accessToken = nextAccessToken;
        refreshed = true;
        upstream = await sendUpstream(accessToken);
      }
    }
  } catch (error) {
    // A refresh failure supersedes the original 401: its status must reach the browser.
    const response = error instanceof TransientAuthError
      ? createTransientAuthResponse(error)
      : NextResponse.json({ success: false, message: "Backend API is unavailable. Please try again." }, { status: 503 });
    if (refreshed && accessToken) setCookiesOnResponse(response, { accessToken });
    return response;
  }

  const responseHeaders = new Headers(upstream.headers);
  for (const name of RESPONSE_HEADERS_TO_STRIP) responseHeaders.delete(name);
  responseHeaders.set("Cache-Control", "no-store");
  const blocked = upstream.status === 403 && /account is blocked/i.test(
    (await upstream.clone().json().catch(() => null))?.message ?? "",
  );
  const response = new NextResponse(upstream.body, { status: upstream.status, headers: responseHeaders });
  if (upstream.status === 401 || blocked) {
    invalidateSessionToken(accessToken);
    clearCookiesOnResponse(response);
  } else {
    if (upstream.status === 403) invalidateSessionToken(accessToken);
    if (refreshed && accessToken) setCookiesOnResponse(response, { accessToken });
  }
  return response;
}

export async function GET(request: Request, context: { params: Promise<{ path: string[] }> }) {
  return proxyRequest(request, context.params);
}
export async function POST(request: Request, context: { params: Promise<{ path: string[] }> }) {
  return proxyRequest(request, context.params);
}
export async function PUT(request: Request, context: { params: Promise<{ path: string[] }> }) {
  return proxyRequest(request, context.params);
}
export async function PATCH(request: Request, context: { params: Promise<{ path: string[] }> }) {
  return proxyRequest(request, context.params);
}
export async function DELETE(request: Request, context: { params: Promise<{ path: string[] }> }) {
  return proxyRequest(request, context.params);
}
