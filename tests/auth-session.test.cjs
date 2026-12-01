const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
const jsx = require("react/jsx-runtime");

const root = path.resolve(__dirname, "..");
const compiled = new Map();
const user = { id: "user-1", firstName: "Test", lastName: "User", email: "test@example.invalid", role: "user", status: "active" };
const success = (data) => ({ success: true, message: "OK", data });
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json", ...headers },
});
const failure = (status, retryAfter) => json({ success: false, message: "Service response" }, status,
  retryAfter ? { "Retry-After": retryAfter } : {});
const tick = () => new Promise(setImmediate);
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

function harness(config = {}) {
  const calls = [], logs = [], redirects = [], timeouts = [], writes = [];
  const stored = new Map([["twinstr-merchant-auth", JSON.stringify({ user })]]);
  const jar = { ...(config.cookies ?? { twinstr_access_token: "test-access", twinstr_refresh_token: "test-refresh" }) };
  const modules = new Map();
  let now = 1_800_000_000_000;
  class TestDate extends Date { static now() { return now; } }
  class NextResponse extends Response {
    constructor(body, init) {
      super(body, init);
      this.cookieWrites = [];
      this.cookies = { set: (name, value, options) => {
        const entry = { name, value, options };
        this.cookieWrites.push(entry);
        writes.push(entry);
      } };
    }
    static json(body, init = {}) {
      const headers = new Headers(init.headers);
      headers.set("Content-Type", "application/json");
      return new NextResponse(JSON.stringify(body), { ...init, headers });
    }
  }
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input), "http://website.test");
    calls.push({ url, init });
    if (config.fetch) return config.fetch(url, init, calls);
    if (url.pathname.endsWith("/auth/me")) return json(success(user));
    if (url.pathname.endsWith("/auth/refresh-token")) return json(success({ accessToken: "new-access" }));
    return json(success({ value: "protected" }));
  };
  const window = {
    localStorage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => stored.set(key, value),
      removeItem: (key) => stored.delete(key),
    },
    location: { pathname: "/import", assign: (url) => redirects.push(url), replace: (url) => redirects.push(url), reload: () => redirects.push("reload") },
  };
  const requireMock = (id) => {
    if (config.dependencies && id in config.dependencies) return config.dependencies[id];
    if (id === "next/headers") return { cookies: async () => ({ get: (name) => jar[name] ? { value: jar[name] } : undefined }) };
    if (id === "next/server") return { NextResponse };
    if (id === "next/navigation") return { redirect: (url) => { redirects.push(url); throw new Error(`REDIRECT ${url}`); } };
    if (id === "react/jsx-runtime") return jsx;
    if (id === "@/lib/server/backend-config") return {
      buildBackendUrl: (suffix) => `http://commerce.test/api/v1${suffix}`,
      getBackendApiBaseUrl: () => "http://commerce.test/api/v1",
      applyBackendCompatibilityHeaders: (headers) => headers,
    };
    if (id.startsWith("@/")) return load(id.slice(2) + (id.includes("components/") ? ".tsx" : ".ts"));
    if (id.startsWith("./") && id.includes("AuthProvider")) return load("components/auth/AuthProvider.tsx");
    if (id.startsWith("./")) return { default: () => null };
    if (id === "node:fs/promises") return {
      mkdir: async () => { throw new Error("Filesystem must not be reached in auth tests"); },
      writeFile: async () => { throw new Error("Filesystem must not be reached in auth tests"); },
    };
    if (id.startsWith("node:")) return require(id);
    throw new Error(`Unexpected dependency ${id}`);
  };
  function load(relative) {
    if (modules.has(relative)) return modules.get(relative);
    if (!compiled.has(relative)) {
      const source = fs.readFileSync(path.join(root, relative), "utf8");
      compiled.set(relative, ts.transpileModule(source, { fileName: relative, compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
      } }).outputText);
    }
    const mod = { exports: {} };
    modules.set(relative, mod.exports);
    vm.runInNewContext(compiled.get(relative), {
      module: mod, exports: mod.exports, require: requireMock,
      Headers, Response, Request, URL, Buffer, FormData, File, Error, Date: TestDate,
      AbortSignal: { any: AbortSignal.any.bind(AbortSignal), timeout: (ms) => {
        timeouts.push(ms);
        if (!config.forceTimeout) return AbortSignal.timeout(ms);
        const controller = new AbortController();
        setImmediate(() => controller.abort(new DOMException("Timed out", "TimeoutError")));
        return controller.signal;
      } },
      fetch, window, setTimeout, clearTimeout,
      process: { env: { NODE_ENV: "test", PRODUCT_AI_AGENT_BASE_URL: "http://ai.test/api" }, cwd: () => root },
      console: { info: (...args) => logs.push(args), error: (...args) => logs.push(args), warn: (...args) => logs.push(args) },
    }, { filename: relative });
    return mod.exports;
  }
  return {
    load, calls, logs, redirects, timeouts, stored, jar, writes,
    advance: (ms) => { now += ms; },
    meCalls: () => calls.filter(({ url }) => url.pathname.endsWith("/auth/me")),
    refreshCalls: () => calls.filter(({ url }) => url.pathname.endsWith("/auth/refresh-token")),
  };
}

function proxyRequest(method = "GET", pathname = "/products") {
  const request = new Request(`http://website.test/api/product-ai${pathname}?limit=10`, {
    method, headers: { Cookie: "twinstr_access_token=test-access", Authorization: "Bearer browser-supplied" },
    ...(method === "POST" ? { body: JSON.stringify({ ids: ["item-1"] }) } : {}),
  });
  request.nextUrl = new URL(request.url);
  return [request, { params: Promise.resolve({ path: pathname.slice(1).split("/") }) }];
}

for (const status of [429, 503, 504]) {
  test(`session ${status} preserves cookies and never refreshes`, async () => {
    const h = harness({ fetch: async () => failure(status, "17") });
    const response = await h.load("lib/server/auth-session.ts").createSessionResponse();
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Retry-After"), "17");
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal((await response.json()).success, false);
    assert.equal(h.refreshCalls().length, 0);
    assert.equal(h.writes.length, 0);
  });
}

test("session network failures do not leak credentials or clear cookies", async () => {
  const h = harness({ fetch: async () => { throw new Error("test-access test-refresh credential failure"); } });
  const response = await h.load("lib/server/auth-session.ts").createSessionResponse();
  assert.equal(response.status, 503);
  assert.equal(h.writes.length, 0);
  assert.equal(h.refreshCalls().length, 0);
  assert.doesNotMatch(await response.text(), /test-access|test-refresh/);
  assert.deepEqual(h.logs, []);
});

test("auth fetch timeout bounds both validation and refresh and leaves cookies intact", async () => {
  for (const cookies of [{ twinstr_access_token: "slow" }, { twinstr_refresh_token: "slow-refresh" }]) {
    const h = harness({ cookies, forceTimeout: true, fetch: async (_, init) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    }) });
    const response = await h.load("lib/server/auth-session.ts").createSessionResponse();
    assert.equal(response.status, 504);
    assert.deepEqual(h.timeouts, [8000]);
    assert.equal(h.writes.length, 0);
  }
});

test("only 401 triggers refresh; blocked accounts and invalid refresh credentials are terminal", async () => {
  for (const config of [{ me: 403, refresh: 200, refreshCalls: 0 }, { me: 401, refresh: 401, refreshCalls: 1 }]) {
    const h = harness({ fetch: async (url) => url.pathname.endsWith("/auth/me") ? failure(config.me) : failure(config.refresh) });
    const response = await h.load("lib/server/auth-session.ts").createSessionResponse();
    assert.equal((await response.json()).data.authenticated, false);
    assert.equal(h.refreshCalls().length, config.refreshCalls);
    assert.equal(h.writes.filter(({ value }) => value === "").length, 4);
  }
});

test("expired and refresh-only sessions recover and set a new access cookie", async () => {
  for (const cookies of [undefined, { commandctr_refresh_token: "legacy-refresh" }]) {
    const h = harness({ cookies, fetch: async (url, init) => {
      if (url.pathname.endsWith("/auth/refresh-token")) return json(success({ accessToken: "new-access" }));
      return init.headers.get("Authorization") === "Bearer new-access" ? json(success(user)) : failure(401);
    } });
    const response = await h.load("lib/server/auth-session.ts").createSessionResponse();
    assert.equal((await response.json()).data.authenticated, true);
    assert.equal(h.refreshCalls().length, 1);
    assert.equal(h.writes[0].value, "new-access");
    assert.equal(h.writes[0].options.httpOnly, true);
  }
});

test("malformed successful auth payloads stay unavailable and are never cached", async () => {
  for (const body of [{ success: true, data: {} }, { success: true, data: { id: "x" } }, { success: false }]) {
    const h = harness({ fetch: async () => json(body) });
    const server = h.load("lib/server/auth-session.ts");
    assert.equal((await server.createSessionResponse()).status, 502);
    assert.equal((await server.createSessionResponse()).status, 502);
    assert.equal(h.meCalls().length, 2);
    assert.equal(h.refreshCalls().length, 0);
    assert.equal(h.writes.length, 0);
  }
});

test("refresh success followed by transient validation preserves all session cookies", async () => {
  const h = harness({ fetch: async (url, init) => {
    if (url.pathname.endsWith("/auth/refresh-token")) return json(success({ accessToken: "new-access" }));
    return init.headers.get("Authorization") === "Bearer new-access" ? failure(429, "60") : failure(401);
  } });
  const response = await h.load("lib/server/auth-session.ts").createSessionResponse();
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "60");
  assert.equal(h.writes.length, 0);
});

test("validation deduplicates twenty concurrent requests, isolates tokens and expires after ten seconds", async () => {
  const h = harness({ fetch: async (_, init) => json(success({ ...user, id: init.headers.get("Authorization") })) });
  const server = h.load("lib/server/auth-session.ts");
  await Promise.all(Array.from({ length: 20 }, () => server.getSessionFromCookies()));
  assert.equal(h.meCalls().length, 1);
  await server.getSessionFromCookies();
  assert.equal(h.meCalls().length, 1);
  h.jar.twinstr_access_token = "different-access";
  assert.equal((await server.getSessionFromCookies()).user.id, "Bearer different-access");
  h.advance(10_001);
  await server.getSessionFromCookies();
  assert.equal(h.meCalls().length, 3);
});

test("validation cache never extends a validated JWT past its expiration", async () => {
  const token = `header.${Buffer.from(JSON.stringify({ exp: 1_800_000_001 })).toString("base64url")}.signature`;
  const h = harness({ cookies: { twinstr_access_token: token } });
  const server = h.load("lib/server/auth-session.ts");
  await server.getSessionFromCookies();
  h.advance(1001);
  await server.getSessionFromCookies();
  assert.equal(h.meCalls().length, 2);
});

test("validation cache evicts old entries instead of growing without bound", async () => {
  const h = harness();
  const server = h.load("lib/server/auth-session.ts");
  for (let i = 0; i < 513; i++) {
    h.jar.twinstr_access_token = `access-${i}`;
    await server.getSessionFromCookies();
  }
  h.jar.twinstr_access_token = "access-0";
  await server.getSessionFromCookies();
  assert.equal(h.meCalls().length, 514);
});

test("validation and refresh inflight maps reject overflow and release all slots", async () => {
  for (const refresh of [false, true]) {
    const pending = deferred();
    const h = harness({ fetch: async () => pending.promise });
    const server = h.load("lib/server/auth-session.ts");
    const run = (i) => refresh ? server.refreshAccessToken(`refresh-${i}`) : server.getSessionFromCookies({
      get: (name) => name === "twinstr_access_token" ? { value: `access-${i}` } : undefined,
    });
    const requests = Array.from({ length: 512 }, (_, i) => run(i));
    await tick();
    await assert.rejects(run(513), (error) => error instanceof server.TransientAuthError && error.status === 503);
    pending.resolve(failure(503));
    const results = await Promise.allSettled(requests);
    assert(results.every(({ status }) => status === "rejected"));
    await assert.rejects(run(514), (error) => error.status === 503);
    assert.equal(h.calls.length, 513);
  }
});

test("concurrent refreshes are deduplicated, transient failures are not remembered", async () => {
  let status = 429;
  const h = harness({ fetch: async () => status === 200 ? json(success({ accessToken: "new-access" })) : failure(status, "8") });
  const server = h.load("lib/server/auth-session.ts");
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => server.refreshAccessToken("shared-refresh")));
  assert.equal(h.refreshCalls().length, 1);
  assert(results.every(({ reason }) => reason instanceof server.TransientAuthError && reason.retryAfter === "8"));
  status = 200;
  assert.equal(await server.refreshAccessToken("shared-refresh"), "new-access");
  assert.equal(h.refreshCalls().length, 2);
});

for (const proxy of ["backend", "product-ai"]) {
  test(`${proxy} forwards upstream 429/503 statuses and Retry-After without clearing cookies`, async () => {
    for (const status of [429, 503]) {
      const h = harness({ fetch: async (url) => url.pathname.endsWith("/auth/me") ? json(success(user)) : failure(status, "31") });
      const response = await h.load(`app/api/${proxy}/[...path]/route.ts`).GET(...proxyRequest());
      assert.equal(response.status, status);
      assert.equal(response.headers.get("Retry-After"), "31");
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(h.writes.length, 0);
      const upstream = h.calls.at(-1);
      assert.equal(upstream.init.headers.has("Cookie"), false);
      assert.equal(upstream.init.headers.get("Authorization"), "Bearer test-access");
      assert.equal(upstream.url.search, "?limit=10");
      assert.equal((await response.json()).success, false);
    }
  });
  test(`${proxy} rejects absent credentials without sending protected requests`, async () => {
    const h = harness({ cookies: {} });
    const response = await h.load(`app/api/${proxy}/[...path]/route.ts`).GET(...proxyRequest());
    assert.equal(response.status, 401);
    assert.equal(h.calls.length, 0);
    assert.equal(h.writes.length, 4);
  });
}

test("AI session failures return retryable errors before any protected operation", async () => {
  for (const pathname of ["/products", "/image/upload"]) {
    const h = harness({ fetch: async () => failure(429, "19") });
    const response = await h.load("app/api/product-ai/[...path]/route.ts").POST(...proxyRequest("POST", pathname));
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("Retry-After"), "19");
    assert.equal(h.calls.length, 1);
    assert.equal(h.refreshCalls().length, 0);
    assert.equal(h.writes.length, 0);
  }
});

test("AI proxy authenticates its local upload branch", async () => {
  const h = harness({ cookies: {} });
  const response = await h.load("app/api/product-ai/[...path]/route.ts").POST(...proxyRequest("POST", "/image/upload"));
  assert.equal(response.status, 401);
  assert.equal(h.calls.length, 0);
});

for (const status of [429, 503]) {
  test(`generic commerce 401 plus refresh ${status} reaches the browser without logout`, async () => {
    const h = harness({ fetch: async (url) => url.pathname.endsWith("/auth/refresh-token") ? failure(status, "23") : failure(401) });
    const response = await h.load("app/api/backend/[...path]/route.ts").POST(...proxyRequest("POST"));
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Retry-After"), "23");
    assert.equal(h.writes.length, 0);
    assert.equal(h.refreshCalls().length, 1);
  });
}

test("commerce successful refresh replays the same request body exactly once", async () => {
  const h = harness({ fetch: async (url, init) => {
    if (url.pathname.endsWith("/auth/refresh-token")) return json(success({ accessToken: "new-access" }));
    return init.headers.get("Authorization") === "Bearer new-access" ? json(success({ saved: true })) : failure(401);
  } });
  const response = await h.load("app/api/backend/[...path]/route.ts").POST(...proxyRequest("POST"));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.saved, true);
  const writes = h.calls.filter(({ url }) => url.pathname.endsWith("/products"));
  assert.equal(writes.length, 2);
  assert.equal(writes[0].init.body.toString(), writes[1].init.body.toString());
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].value, "new-access");
  assert.deepEqual(h.logs, []);
});

test("commerce only clears cookies for invalid credentials or a blocked account, not role denials", async () => {
  for (const [status, message, cleared] of [[401, "Invalid token", 4], [403, "Your account is blocked", 4], [403, "Not allowed", 0]]) {
    const h = harness({ fetch: async () => json({ success: false, message }, status) });
    const response = await h.load("app/api/backend/[...path]/route.ts").GET(...proxyRequest());
    assert.equal(response.status, status);
    assert.equal((await response.json()).success, false);
    assert.equal(h.writes.length, cleared);
    assert.equal(h.refreshCalls().length, status === 401 ? 1 : 0);
  }
});

test("commerce rejection invalidates a previous successful validation cache entry", async () => {
  let invalid = false;
  const h = harness({ fetch: async (url) => url.pathname.endsWith("/auth/me") && !invalid ? json(success(user)) : failure(401) });
  const server = h.load("lib/server/auth-session.ts");
  await server.getSessionFromCookies();
  invalid = true;
  await h.load("app/api/backend/[...path]/route.ts").GET(...proxyRequest());
  assert.equal((await server.getSessionFromCookies()).user, null);
  assert.equal(h.meCalls().length, 2);
});

for (const proxy of ["backend", "product-ai"]) {
  test(`${proxy} retains refreshed cookies when the target service is unreachable`, async () => {
    const h = harness({ fetch: async (url, init) => {
      if (url.pathname.endsWith("/auth/refresh-token")) return json(success({ accessToken: "new-access" }));
      if (url.pathname.endsWith("/auth/me")) return init.headers.get("Authorization") === "Bearer new-access" ? json(success(user)) : failure(401);
      if (init.headers.get("Authorization") !== "Bearer new-access") return failure(401);
      throw new Error("fetch failed");
    } });
    const response = await h.load(`app/api/${proxy}/[...path]/route.ts`).GET(...proxyRequest());
    assert.equal(response.status, 503);
    assert.equal(h.writes.length, 1);
    assert.equal(h.writes[0].value, "new-access");
  });
}

for (const route of ["login", "register"]) {
  test(`${route} propagates rate limits, errors and retry guidance without altering an existing identity`, async () => {
    const h = harness({ fetch: async () => failure(429, "Sun, 29 Nov 2026 12:00:00 GMT") });
    const response = await h.load(`app/api/auth/${route}/route.ts`).POST(new Request("http://website.test", { method: "POST", body: "{}" }));
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("Retry-After"), "Sun, 29 Nov 2026 12:00:00 GMT");
    assert.equal(h.writes.length, 0);
  });
}

test("logout clears current and legacy cookies and invalidates the cached user", async () => {
  const h = harness();
  const server = h.load("lib/server/auth-session.ts");
  await server.getSessionFromCookies();
  const response = await h.load("app/api/auth/logout/route.ts").POST();
  assert.equal((await response.json()).data.loggedOut, true);
  assert.equal(h.writes.length, 4);
  assert(h.writes.every(({ value, options }) => value === "" && options.maxAge === 0));
  await server.getSessionFromCookies();
  assert.equal(h.meCalls().length, 2);
});

for (const status of [429, 503]) {
  test(`browser ${status} errors retain stored identity and do not redirect`, async () => {
    const h = harness({ fetch: async () => failure(status, "9") });
    const auth = h.load("lib/auth.ts");
    await assert.rejects(auth.requestWithAuth("/products"), (error) => error instanceof auth.TransientApiError && error.status === status && error.retryAfter === "9");
    await assert.rejects(auth.authApi.getSession(), (error) => error instanceof auth.TransientApiError);
    assert(h.stored.has("twinstr-merchant-auth"));
    assert.deepEqual(h.redirects, []);
    assert.deepEqual(h.logs, []);
  });
}

test("browser network failures and session timeouts preserve stored identity", async () => {
  const h = harness({ fetch: async () => { throw new Error("network unavailable"); } });
  const auth = h.load("lib/auth.ts");
  await assert.rejects(auth.requestWithAuth("/products"), auth.TransientApiError);
  await assert.rejects(auth.authApi.getSession(), auth.TransientApiError);
  assert(h.stored.has("twinstr-merchant-auth"));
  assert.deepEqual(h.redirects, []);
  assert.deepEqual(h.timeouts, [30_000]);
});

test("browser confirmed 401 and blocked account errors clear identity and go to login", async () => {
  for (const [status, message] of [[401, "Authentication is required."], [403, "Your account is blocked"]]) {
    const h = harness({ fetch: async () => json({ success: false, message }, status) });
    const auth = h.load("lib/auth.ts");
    await assert.rejects(auth.requestWithAuth("/products"), (error) => error instanceof auth.ApiClientError && error.status === status);
    assert.equal(h.stored.size, 0);
    assert.deepEqual(h.redirects, ["/login"]);
  }
});

function hooks() {
  const values = [], effects = [];
  let cursor = 0;
  const slots = [];
  const changed = (before, after) => !before || before.some((value, i) => value !== after[i]);
  const react = {
    createContext: () => ({ Provider: "AuthContext.Provider" }),
    useContext: () => react.context,
    useState: (initial) => {
      const index = cursor++;
      if (!(index in values)) values[index] = initial;
      return [values[index], (next) => { values[index] = typeof next === "function" ? next(values[index]) : next; }];
    },
    useRef: (initial) => {
      const index = cursor++;
      if (!(index in values)) values[index] = { current: initial };
      return values[index];
    },
    useCallback: (callback, dependencies) => {
      const index = cursor++;
      if (!slots[index] || changed(slots[index].dependencies, dependencies)) slots[index] = { dependencies, callback };
      return slots[index].callback;
    },
    useEffect: (effect, dependencies) => {
      const index = cursor++;
      if (!slots[index] || changed(slots[index].dependencies, dependencies)) {
        slots[index] = { dependencies };
        effects.push(effect);
      }
    },
  };
  return {
    react,
    render: (component, props) => {
      cursor = 0;
      const tree = component(props);
      for (const effect of effects.splice(0)) effect();
      return tree;
    },
  };
}
function textOf(tree) {
  if (tree == null || typeof tree === "boolean") return "";
  if (typeof tree === "string") return tree;
  if (Array.isArray(tree)) return tree.map(textOf).join(" ");
  return textOf(tree.props?.children);
}
function buttons(tree) {
  if (!tree || typeof tree !== "object") return [];
  if (Array.isArray(tree)) return tree.flatMap(buttons);
  return [...(tree.type === "button" ? [tree] : []), ...buttons(tree.props?.children)];
}

test("AuthProvider withholds protected content on transient startup and allows a verified retry", async () => {
  const hook = hooks();
  let healthy = false;
  const h = harness({ dependencies: { react: hook.react }, fetch: async () => healthy ? json(success({ authenticated: true, user })) : failure(429, "12") });
  const { AuthProvider } = h.load("components/auth/AuthProvider.tsx");
  let tree = hook.render(AuthProvider, { children: "PROTECTED CONTENT" });
  assert.match(textOf(tree), /Loading/);
  await tick();
  tree = hook.render(AuthProvider, { children: "PROTECTED CONTENT" });
  assert.match(textOf(tree), /Retry session check/);
  assert.doesNotMatch(textOf(tree), /PROTECTED CONTENT/);
  assert.equal(tree.props.value.initialized, false);
  assert.equal(tree.props.value.isAuthenticated, false);
  assert.equal(tree.props.value.user, null);
  assert(h.stored.has("twinstr-merchant-auth"));
  assert.deepEqual(h.redirects, []);
  healthy = true;
  await buttons(tree)[0].props.onClick();
  await tick();
  tree = hook.render(AuthProvider, { children: "PROTECTED CONTENT" });
  assert.equal(tree.props.value.isAuthenticated, true);
  assert.match(textOf(tree), /PROTECTED CONTENT/);
});

test("AuthProvider never accepts localStorage as authentication when startup fails", async () => {
  const hook = hooks();
  const h = harness({ dependencies: { react: hook.react }, fetch: async () => { throw new Error("offline"); } });
  const { AuthProvider } = h.load("components/auth/AuthProvider.tsx");
  hook.render(AuthProvider, { children: "SECRET" });
  await tick();
  const tree = hook.render(AuthProvider, { children: "SECRET" });
  assert.equal(tree.props.value.isAuthenticated, false);
  assert.doesNotMatch(textOf(tree), /SECRET/);
  assert(h.stored.has("twinstr-merchant-auth"));
});

test("AuthProvider stale bootstrap cannot undo logout", async () => {
  const hook = hooks();
  const pending = deferred();
  const h = harness({ dependencies: { react: hook.react }, fetch: async (url) => url.pathname.endsWith("/session") ? pending.promise : json(success({ loggedOut: true })) });
  const { AuthProvider } = h.load("components/auth/AuthProvider.tsx");
  const initial = hook.render(AuthProvider, { children: "SECRET" });
  await initial.props.value.logout();
  pending.resolve(json(success({ authenticated: true, user })));
  await tick();
  const tree = hook.render(AuthProvider, { children: "SECRET" });
  assert.equal(tree.props.value.initialized, true);
  assert.equal(tree.props.value.isAuthenticated, false);
  assert.equal(tree.props.value.user, null);
  assert.equal(h.stored.size, 0);
});

test("server layouts handle temporary auth outages without redirecting or rendering protected content", async () => {
  const h = harness({ dependencies: { react: hooks().react }, fetch: async () => failure(503) });
  const dashboard = await h.load("app/(dashboard)/layout.tsx").default({ children: "SECRET" });
  assert.equal(dashboard.props.recoverSession, true);
  assert.doesNotMatch(textOf(dashboard), /SECRET/);
  assert.equal(await h.load("app/(auth)/layout.tsx").default({ children: "LOGIN" }), "LOGIN");
  assert.deepEqual(h.redirects, []);
});

test("AuthGuard redirects only confirmed missing sessions and reloads withheld pages after verification", () => {
  for (const [initialized, authenticated, recoverSession, expected] of [[false, false, false, []], [true, false, false, ["/login"]], [true, true, true, ["reload"]], [true, true, false, []]]) {
    const hook = hooks();
    hook.react.context = { initialized, isAuthenticated: authenticated };
    const h = harness({ dependencies: { react: hook.react } });
    const tree = hook.render(h.load("components/auth/AuthGuard.tsx").default, { children: "SECRET", recoverSession });
    assert.deepEqual(h.redirects, expected);
    assert.equal(textOf(tree).includes("SECRET"), initialized && authenticated && !recoverSession);
  }
});


test("login success establishes HTTP-only cookies without returning tokens, and rejects blocked or invalid users", async () => {
  for (const [status, data, expected, cookieCount] of [
    [200, { user, accessToken: "access-secret", refreshToken: "refresh-secret" }, 200, 2],
    [200, { user: { ...user, status: "blocked" }, accessToken: "access-secret", refreshToken: "refresh-secret" }, 403, 0],
    [200, { user }, 502, 0],
    [401, null, 401, 0],
    [403, null, 403, 0],
  ]) {
    const h = harness({ fetch: async () => status === 200 ? json(success(data)) : failure(status) });
    const response = await h.load("app/api/auth/login/route.ts").POST(new Request("http://website.test/api/auth/login", { method: "POST", body: "{}" }));
    assert.equal(response.status, expected);
    assert.equal(h.writes.length, cookieCount);
    assert(h.writes.every(({ options }) => options.httpOnly && options.sameSite === "lax"));
    assert.doesNotMatch(await response.text(), /access-secret|refresh-secret/);
  }
});

test("AuthProvider confirms missing sessions without trusting a saved browser identity", async () => {
  const hook = hooks();
  const h = harness({ dependencies: { react: hook.react }, fetch: async () => json(success({ authenticated: false, user: null })) });
  const { AuthProvider } = h.load("components/auth/AuthProvider.tsx");
  hook.render(AuthProvider, { children: "PUBLIC CONTENT" });
  await tick();
  const tree = hook.render(AuthProvider, { children: "PUBLIC CONTENT" });
  assert.equal(tree.props.value.initialized, true);
  assert.equal(tree.props.value.isAuthenticated, false);
  assert.equal(tree.props.value.user, null);
  assert.equal(h.stored.size, 0);
});
