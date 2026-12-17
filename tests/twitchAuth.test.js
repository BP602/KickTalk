import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MODERATION_SCOPES, createTwitchAuth } from "../src/main/services/twitch/auth.js";
import { ELEVATED_SCOPES } from "../src/main/services/twitch/subscriptionTypes.js";

// Model the HTTP listener lifecycle and drive its real request handler directly.
// No ports, desktop browser, Twitch account, or external network are needed.
const http = vi.hoisted(() => ({ servers: [], portBusy: false, delayListen: false }));
vi.mock("node:http", () => ({
  createServer: (_options, handleRequest) => {
    const server = Object.assign(new EventEmitter(), {
      listening: false,
      handleRequest,
      close() {
        this.listening = false;
      },
      listen(options, onListening) {
        this.options = options;
        this.bind = () => {
          if (http.portBusy) this.emit("error", Object.assign(new Error(), { code: "EADDRINUSE" }));
          else {
            this.listening = true;
            onListening();
          }
        };
        if (!http.delayListen) this.bind();
      },
    });
    http.servers.push(server);
    return server;
  },
}));

const REDIRECT = "http://localhost:17653/twitch/callback";
const SCOPES = ["user:read:chat", "user:write:chat"];
const GRANTED = [...SCOPES, ...ELEVATED_SCOPES];
const HOUR = 60 * 60 * 1000;
const clients = [];

const tokens = (suffix = "one") => ({
  access_token: `access-${suffix}`,
  refresh_token: `refresh-${suffix}`,
  expires_in: 14_400,
});
const identity = (overrides = {}) => ({
  client_id: "public-client",
  user_id: "123",
  login: "example",
  scopes: SCOPES,
  expires_in: 14_400,
  ...overrides,
});
const response = (body, status = 200) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function storage(backend = "gnome_libsecret") {
  const values = new Map();
  const ciphertext = new Map();
  return {
    values,
    store: {
      get: (key) => values.get(key),
      set: vi.fn((key, value) => values.set(key, value)),
      delete: (key) => values.delete(key),
    },
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => backend,
      encryptString: vi.fn((text) => {
        const encrypted = Buffer.from(`opaque-${ciphertext.size}`);
        ciphertext.set(encrypted.toString(), text);
        return encrypted;
      }),
      decryptString: vi.fn((buffer) => ciphertext.get(buffer.toString())),
    },
  };
}

function fixture(options = {}) {
  const saved = storage();
  const fetch = vi.fn(async (url) => {
    switch (new URL(url).pathname) {
      case "/oauth2/token":
        return response(tokens());
      case "/oauth2/validate":
        return response(identity());
      case "/oauth2/revoke":
        return response(null);
      default:
        throw new Error("Unexpected request");
    }
  });
  const openExternal = vi.fn();
  const statusChanges = [];
  const listeners = new Set();
  const auth = createTwitchAuth({
    ...saved,
    clientId: "public-client",
    redirectUri: REDIRECT,
    platform: "linux",
    fetch,
    openExternal,
    onChange: (status) => {
      statusChanges.push(status);
      for (const listener of listeners) listener(status);
    },
    ...options,
  });
  clients.push(auth);

  function whenStatus(predicate) {
    const current = auth.status();
    if (predicate(current)) return Promise.resolve(current);
    return new Promise((resolve) => {
      function listener(status) {
        if (predicate(status)) {
          listeners.delete(listener);
          resolve(status);
        }
      }
      listeners.add(listener);
    });
  }

  async function begin() {
    await auth.login();
    return new URL(openExternal.mock.lastCall[0]).searchParams;
  }

  async function signIn() {
    const params = await begin();
    dispatch({ state: params.get("state"), code: "callback-code" });
    return whenStatus((status) => status.account !== null);
  }

  const calls = (endpoint) => fetch.mock.calls.filter(([url]) => url.endsWith(`/${endpoint}`)).map(([, init]) => init);
  return { ...saved, auth, fetch, openExternal, statusChanges, whenStatus, begin, signIn, calls };
}

function dispatch(query, { method = "GET", host = "localhost:17653", path = "/twitch/callback" } = {}) {
  const res = { writeHead: vi.fn(), end: vi.fn() };
  http.servers.at(-1).handleRequest({ method, headers: { host }, url: `${path}?${new URLSearchParams(query)}` }, res);
  return {
    status: res.writeHead.mock.lastCall[0],
    headers: res.writeHead.mock.lastCall[1],
    body: res.end.mock.lastCall[0],
  };
}

beforeEach(() => {
  http.servers.length = 0;
  http.portBusy = false;
  http.delayListen = false;
});
afterEach(() => {
  for (const auth of clients.splice(0)) auth.dispose();
  vi.useRealTimers();
});

describe("Twitch OAuth loopback", () => {
  it("does not contact Twitch or start a listener before opt-in", async () => {
    const { auth, fetch, openExternal } = fixture();
    expect(await auth.start()).toEqual({
      configured: true,
      account: null,
      pending: false,
      elevated: false,
      moderation: false,
      moderationGranted: false,
      sessionOnly: false,
    });
    await expect(auth.credentials()).rejects.toMatchObject({ code: "not_signed_in" });
    await auth.logout();
    expect(fetch).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    expect(http.servers).toHaveLength(0);
  });

  it.each([undefined, "http://example.test:17653/twitch/callback", "https://localhost:17653/twitch/callback"])(
    "refuses unsafe or missing redirect configuration %s",
    async (redirectUri) => {
      const { auth, fetch, openExternal } = fixture({ redirectUri });
      expect(await auth.login()).toMatchObject({ configured: false, pending: false, error: "not_configured" });
      expect(openExternal).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("exchanges a valid callback once using the browser's S256 challenge, and rejects forged callback requests", async () => {
    const { auth, begin, openExternal, whenStatus, calls, statusChanges } = fixture();
    const params = await begin();
    const target = new URL(openExternal.mock.lastCall[0]);
    const state = params.get("state");
    expect(target.origin + target.pathname).toBe("https://id.twitch.tv/oauth2/authorize");
    expect(Object.fromEntries(params)).toMatchObject({
      client_id: "public-client",
      redirect_uri: REDIRECT,
      response_type: "code",
      scope: SCOPES.join(" "),
      code_challenge_method: "S256",
    });
    expect(state).toMatch(/^[\w-]{43}$/);
    expect(http.servers[0].options).toMatchObject({ host: "127.0.0.1", port: 17653 });
    const legitimate = { state, code: "callback-code" };
    expect(dispatch(legitimate, { host: "not-loopback.test:17653" }).status).toBe(400);
    expect(dispatch(legitimate, { method: "POST" }).status).toBe(405);
    expect(dispatch(legitimate, { path: REDIRECT }).status).toBe(404);
    expect(dispatch({ ...legitimate, state: "forgery" }).status).toBe(400);
    expect(
      dispatch([
        ["state", state],
        ["state", state],
        ["code", "callback-code"],
      ]).status,
    ).toBe(400);
    expect(auth.status()).toMatchObject({ pending: true, account: null });
    expect(calls("token")).toHaveLength(0);

    const callback = dispatch(legitimate);
    expect(callback.status).toBe(200);
    expect(callback.headers).toMatchObject({ "cache-control": "no-store", "referrer-policy": "no-referrer" });
    expect(callback.body).not.toContain(legitimate.code);
    expect(dispatch(legitimate).status).toBe(400);
    expect(await whenStatus((snapshot) => snapshot.account !== null)).toEqual({
      configured: true,
      account: { id: "123", login: "example" },
      pending: false,
      elevated: false,
      moderation: false,
      moderationGranted: false,
      sessionOnly: false,
    });
    expect(calls("token")).toHaveLength(1);
    const fields = calls("token")[0].body;
    expect(Object.fromEntries(fields)).toEqual({
      grant_type: "authorization_code",
      client_id: "public-client",
      redirect_uri: REDIRECT,
      code: "callback-code",
      code_verifier: expect.stringMatching(/^[\w-]{43,128}$/),
    });
    expect(createHash("sha256").update(fields.get("code_verifier")).digest("base64url")).toBe(
      params.get("code_challenge"),
    );
    expect(JSON.stringify(statusChanges)).not.toMatch(/access-one|refresh-one|callback-code/);
    expect(await auth.credentials()).toEqual({ clientId: "public-client", accessToken: "access-one", userId: "123" });
    expect(http.servers[0].listening).toBe(false);
  });

  it("discards old callback state after cancellation and reports denial without leaking Twitch's description", async () => {
    const { auth, begin, fetch } = fixture();
    const first = await begin();
    expect(await auth.cancel()).toMatchObject({ pending: false, account: null });
    const second = await begin();
    expect(second.get("state")).not.toBe(first.get("state"));
    expect(second.get("code_challenge")).not.toBe(first.get("code_challenge"));
    expect(dispatch({ state: first.get("state"), code: "late" }).status).toBe(400);
    expect(auth.status().pending).toBe(true);
    expect(
      dispatch({ state: second.get("state"), error: "access_denied", error_description: "private detail" }).status,
    ).toBe(400);
    expect(auth.status().error).toBe("denied");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("exposes a port conflict without launching the browser", async () => {
    http.portBusy = true;
    const { auth, openExternal } = fixture();
    expect(await auth.login()).toMatchObject({ pending: false, error: "port_in_use" });
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("closes a cancelled listener even if its bind completes later", async () => {
    http.delayListen = true;
    const { auth, openExternal } = fixture();
    const starting = auth.login();
    auth.cancel();
    http.servers[0].bind();
    expect(await starting).toMatchObject({ pending: false, account: null });
    expect(http.servers[0].listening).toBe(false);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("closes the listener when opening the browser fails", async () => {
    const { auth, openExternal } = fixture();
    openExternal.mockRejectedValue(new Error("not public"));
    expect(await auth.login()).toMatchObject({ pending: false, error: "browser_failed" });
    expect(http.servers[0].listening).toBe(false);
  });

  it("times out without exchanging a late callback", async () => {
    vi.useFakeTimers();
    const { auth, fetch, begin } = fixture();
    const query = await begin();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(auth.status()).toMatchObject({ pending: false, error: "timeout" });
    expect(http.servers[0].listening).toBe(false);
    expect(dispatch({ state: query.get("state"), code: "too-late" }).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("revokes tokens issued by a code exchange that completes after cancellation", async () => {
    const { auth, begin, fetch, calls } = fixture();
    const exchange = deferred();
    const revoked = deferred();
    fetch.mockReturnValueOnce(exchange.promise).mockImplementationOnce(async () => {
      revoked.resolve();
      return response(null);
    });
    const params = await begin();
    dispatch({ state: params.get("state"), code: "callback-code" });
    auth.cancel();
    exchange.resolve(response(tokens()));
    await revoked.promise;
    expect(calls("revoke").map(({ body }) => body.get("token"))).toEqual(["access-one"]);
    expect(calls("validate")).toHaveLength(0);
    expect(auth.status()).toMatchObject({ pending: false, account: null });
  });
});

describe("Twitch elevated opt-in", () => {
  // Twitch reports every requested scope the user granted; make validation report them all.
  const granting = (scopes) => (fetch) =>
    fetch.mockImplementation(async (url) => {
      switch (new URL(url).pathname) {
        case "/oauth2/token":
          return response(tokens());
        case "/oauth2/validate":
          return response(identity({ scopes }));
        default:
          return response(null);
      }
    });

  const scopeList = (params) => params.get("scope").split(" ");

  it("only flags the opt-in once enabled, and enables without a browser when Twitch already granted the scopes", async () => {
    const { auth, fetch, signIn, openExternal, statusChanges } = fixture();
    granting(GRANTED)(fetch);
    await signIn();
    expect(auth.status().elevated).toBe(false);
    expect(openExternal).toHaveBeenCalledTimes(1);

    expect(await auth.setElevated(true)).toMatchObject({ elevated: true, pending: false, account: { id: "123" } });
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(http.servers).toHaveLength(1);
    expect(statusChanges.at(-1).elevated).toBe(true);
  });

  it("restores the persisted opt-in after a restart once validation confirms the scopes", async () => {
    const saved = storage();
    const first = fixture(saved);
    granting(GRANTED)(first.fetch);
    await first.signIn();
    await first.auth.setElevated(true);
    first.auth.dispose();

    const second = fixture(saved);
    granting(GRANTED)(second.fetch);
    expect(second.auth.status().elevated).toBe(false);
    expect(await second.auth.start()).toMatchObject({ elevated: true, account: { id: "123" } });
    expect(second.openExternal).not.toHaveBeenCalled();
  });

  it("reports the opt-in off, without signing out, when validation finds the elevated scopes missing", async () => {
    const saved = storage();
    const first = fixture(saved);
    granting(GRANTED)(first.fetch);
    await first.signIn();
    await first.auth.setElevated(true);
    first.auth.dispose();

    const second = fixture(saved);
    granting(SCOPES)(second.fetch);
    const started = await second.auth.start();
    expect(started).toMatchObject({ elevated: false, account: { id: "123" }, pending: false });
    expect(started).not.toHaveProperty("error");
    expect(saved.values.size).toBe(1);
    await expect(second.auth.credentials()).resolves.toMatchObject({ userId: "123" });
  });

  it("starts a consent flow with the elevated scopes when Twitch has not granted them, and only then", async () => {
    const { auth, fetch, begin, openExternal, whenStatus } = fixture();
    const plain = await begin();
    expect(scopeList(plain)).toEqual(SCOPES);
    expect(plain.get("force_verify")).toBeNull();
    dispatch({ state: plain.get("state"), code: "callback-code" });
    await whenStatus((status) => status.account !== null);

    expect(await auth.setElevated(true)).toMatchObject({ pending: true, elevated: false });
    const upgrade = new URL(openExternal.mock.lastCall[0]).searchParams;
    expect(scopeList(upgrade)).toEqual([...SCOPES, ...ELEVATED_SCOPES]);
    expect(upgrade.get("force_verify")).toBe("true");
    expect(upgrade.get("code_challenge_method")).toBe("S256");

    granting(GRANTED)(fetch);
    dispatch({ state: upgrade.get("state"), code: "upgrade-code" });
    expect(await whenStatus((status) => status.elevated)).toMatchObject({
      account: { id: "123", login: "example" },
      pending: false,
      elevated: true,
    });

    // While the opt-in is on, signing in again keeps asking for the elevated scopes.
    await auth.login();
    expect(scopeList(new URL(openExternal.mock.lastCall[0]).searchParams)).toEqual([...SCOPES, ...ELEVATED_SCOPES]);
    auth.cancel();

    // Logging out ends the session and its opt-in; the next plain sign-in asks for the base scopes only.
    await auth.logout();
    await auth.login();
    expect(scopeList(new URL(openExternal.mock.lastCall[0]).searchParams)).toEqual(SCOPES);
  });

  it("reports a denied or failed upgrade like a login failure and leaves the session and opt-in unchanged", async () => {
    const { auth, fetch, signIn, begin, openExternal, whenStatus, values } = fixture();
    granting(SCOPES)(fetch);
    await signIn();
    const before = values.get("session");

    await auth.setElevated(true);
    const upgrade = new URL(openExternal.mock.lastCall[0]).searchParams;
    dispatch({ state: upgrade.get("state"), error: "access_denied" });
    expect(await whenStatus((status) => status.error === "denied")).toMatchObject({
      account: { id: "123" },
      pending: false,
      elevated: false,
    });
    expect(values.get("session")).toBe(before);
    await expect(auth.credentials()).resolves.toMatchObject({ accessToken: "access-one" });

    // The failed upgrade was not remembered: a normal sign-in still asks for the base scopes only.
    expect(scopeList(await begin())).toEqual(SCOPES);
  });

  it("requires a verified account before it starts an upgrade", async () => {
    const saved = storage();
    const first = fixture(saved);
    expect(await first.auth.setElevated(true)).toMatchObject({
      account: null,
      pending: false,
      elevated: false,
      error: "not_signed_in",
    });
    expect(first.openExternal).not.toHaveBeenCalled();
    await first.signIn();
    first.auth.dispose();

    const second = fixture(saved);
    const validation = deferred();
    second.fetch.mockReturnValueOnce(validation.promise);
    const restoring = second.auth.start();
    expect(await second.auth.setElevated(true)).toMatchObject({
      account: null,
      pending: false,
      elevated: false,
      error: "not_signed_in",
    });
    expect(second.openExternal).not.toHaveBeenCalled();
    validation.resolve(response(identity()));
    expect(await restoring).toMatchObject({ account: { id: "123" }, elevated: false });
  });

  it.each([
    ["a different Twitch account", identity({ user_id: "456", scopes: GRANTED }), "upgrade", "account_mismatch"],
    ["only the base scopes", identity(), "upgrade", "elevated_scope_missing"],
    ["the current token with only base scopes", identity(), "one", "elevated_scope_missing"],
  ])("preserves the original verified session when an upgrade returns %s", async (_, granted, suffix, reason) => {
    const { auth, fetch, signIn, openExternal, whenStatus, calls, values } = fixture();
    await signIn();
    const before = values.get("session");
    expect(await auth.setElevated(true)).toMatchObject({ pending: true });

    fetch.mockResolvedValueOnce(response(tokens(suffix))).mockResolvedValueOnce(response(granted));
    const upgrade = new URL(openExternal.mock.lastCall[0]).searchParams;
    dispatch({ state: upgrade.get("state"), code: "upgrade-code" });
    expect(await whenStatus((status) => !status.pending)).toMatchObject({
      account: { id: "123" },
      elevated: false,
      error: reason,
    });
    expect(values.get("session")).toBe(before);
    await expect(auth.credentials()).resolves.toMatchObject({ accessToken: "access-one", userId: "123" });
    expect(calls("revoke").map(({ body }) => body.get("token"))).toEqual(suffix === "one" ? [] : ["access-upgrade"]);
  });

  it("does not turn the opt-in on when the upgrade's code exchange fails", async () => {
    const { auth, fetch, signIn, openExternal, whenStatus } = fixture();
    await signIn();
    await auth.setElevated(true);
    const upgrade = new URL(openExternal.mock.lastCall[0]).searchParams;
    fetch.mockResolvedValueOnce(response(null, 400));
    dispatch({ state: upgrade.get("state"), code: "bad-code" });
    expect(await whenStatus((status) => status.error === "exchange_failed")).toMatchObject({
      account: { id: "123" },
      elevated: false,
    });
    await expect(auth.credentials()).resolves.toMatchObject({ accessToken: "access-one" });
  });

  it("disables the opt-in without contacting Twitch, persists the change, and cancels a pending upgrade", async () => {
    const saved = storage();
    const first = fixture(saved);
    granting(GRANTED)(first.fetch);
    await first.signIn();
    await first.auth.setElevated(true);
    const requests = first.fetch.mock.calls.length;
    expect(await first.auth.setElevated(false)).toMatchObject({ elevated: false, account: { id: "123" } });
    expect(first.fetch).toHaveBeenCalledTimes(requests);
    first.auth.dispose();

    const second = fixture(saved);
    granting(GRANTED)(second.fetch);
    expect(await second.auth.start()).toMatchObject({ elevated: false, account: { id: "123" } });

    const pending = fixture();
    granting(SCOPES)(pending.fetch);
    await pending.signIn();
    await pending.auth.setElevated(true);
    expect(pending.auth.status().pending).toBe(true);
    expect(await pending.auth.setElevated(false)).toMatchObject({ pending: false, elevated: false });
  });
});

describe("Twitch moderation opt-in", () => {
  const ALL = [...new Set([...GRANTED, ...MODERATION_SCOPES])];
  const MODERATION_GRANTED = [...SCOPES, ...MODERATION_SCOPES];
  const granting = (scopes) => (fetch) =>
    fetch.mockImplementation(async (url) => {
      switch (new URL(url).pathname) {
        case "/oauth2/token":
          return response(tokens());
        case "/oauth2/validate":
          return response(identity({ scopes }));
        default:
          return response(null);
      }
    });
  const scopeList = (params) => params.get("scope").split(" ");
  const lastRequest = (openExternal) => new URL(openExternal.mock.lastCall[0]).searchParams;

  it("asks for the moderation scopes only when the opt-in is enabled, then reports it on", async () => {
    const { auth, fetch, begin, openExternal, whenStatus } = fixture();
    const plain = await begin();
    expect(scopeList(plain)).toEqual(SCOPES);
    dispatch({ state: plain.get("state"), code: "callback-code" });
    expect(await whenStatus((status) => status.account !== null)).toMatchObject({
      moderation: false,
      moderationGranted: false,
    });

    expect(await auth.setModeration(true)).toMatchObject({ pending: true, moderation: false });
    const upgrade = lastRequest(openExternal);
    expect(scopeList(upgrade)).toEqual([...SCOPES, ...MODERATION_SCOPES]);
    expect(upgrade.get("force_verify")).toBe("true");

    granting(MODERATION_GRANTED)(fetch);
    dispatch({ state: upgrade.get("state"), code: "upgrade-code" });
    expect(await whenStatus((status) => status.moderation)).toMatchObject({
      account: { id: "123" },
      pending: false,
      moderation: true,
      moderationGranted: true,
      elevated: false,
    });

    // While the opt-in is on, signing in again keeps asking for its scopes; after logout the base scopes only.
    await auth.login();
    expect(scopeList(lastRequest(openExternal))).toEqual([...SCOPES, ...MODERATION_SCOPES]);
    auth.cancel();
    await auth.logout();
    await auth.login();
    expect(scopeList(lastRequest(openExternal))).toEqual(SCOPES);
  });

  it("enables without a browser when Twitch already granted the scopes", async () => {
    const { auth, fetch, signIn, openExternal } = fixture();
    granting(ALL)(fetch);
    await signIn();
    expect(await auth.setModeration(true)).toMatchObject({ moderation: true, pending: false });
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(await auth.setModeration(false)).toMatchObject({ moderation: false, moderationGranted: true });
    expect(openExternal).toHaveBeenCalledTimes(1);
  });

  it("requests the union with the elevated scopes once, and each opt-in survives the other being enabled or disabled", async () => {
    const { auth, fetch, signIn, openExternal, whenStatus } = fixture();
    granting(SCOPES)(fetch);
    await signIn();

    await auth.setElevated(true);
    granting(GRANTED)(fetch);
    dispatch({ state: lastRequest(openExternal).get("state"), code: "elevated-code" });
    await whenStatus((status) => status.elevated);

    // user:read:moderated_channels is in both sets and requested once.
    await auth.setModeration(true);
    const both = scopeList(lastRequest(openExternal));
    expect(both).toEqual([...SCOPES, ...ELEVATED_SCOPES, "moderator:manage:banned_users", "moderator:manage:chat_messages"]);
    expect(both.filter((scope) => scope === "user:read:moderated_channels")).toHaveLength(1);
    granting(ALL)(fetch);
    dispatch({ state: lastRequest(openExternal).get("state"), code: "moderation-code" });
    expect(await whenStatus((status) => status.moderation)).toMatchObject({ elevated: true, moderation: true });

    expect(await auth.setElevated(false)).toMatchObject({ elevated: false, moderation: true });
    expect(await auth.setModeration(false)).toMatchObject({ elevated: false, moderation: false });
    expect(await auth.setElevated(true)).toMatchObject({ elevated: true, moderation: false });
    expect(await auth.setModeration(true)).toMatchObject({ elevated: true, moderation: true });
  });

  it("keeps the elevated opt-in when it is enabled after moderation", async () => {
    const { auth, fetch, signIn, openExternal, whenStatus } = fixture();
    granting(SCOPES)(fetch);
    await signIn();
    await auth.setModeration(true);
    granting(MODERATION_GRANTED)(fetch);
    dispatch({ state: lastRequest(openExternal).get("state"), code: "moderation-code" });
    await whenStatus((status) => status.moderation);

    await auth.setElevated(true);
    expect(scopeList(lastRequest(openExternal))).toEqual([
      ...SCOPES,
      ...ELEVATED_SCOPES,
      "moderator:manage:banned_users",
      "moderator:manage:chat_messages",
    ]);
    granting(ALL)(fetch);
    dispatch({ state: lastRequest(openExternal).get("state"), code: "elevated-code" });
    expect(await whenStatus((status) => status.elevated)).toMatchObject({ elevated: true, moderation: true });
  });

  it.each([
    ["only the base scopes", identity(), "upgrade"],
    ["the current token with only base scopes", identity(), "one"],
  ])("preserves the verified session when the upgrade returns %s", async (_, granted, suffix) => {
    const { auth, fetch, signIn, openExternal, whenStatus, values } = fixture();
    await signIn();
    const before = values.get("session");
    await auth.setModeration(true);
    fetch.mockResolvedValueOnce(response(tokens(suffix))).mockResolvedValueOnce(response(granted));
    dispatch({ state: lastRequest(openExternal).get("state"), code: "upgrade-code" });
    expect(await whenStatus((status) => !status.pending)).toMatchObject({
      account: { id: "123" },
      moderation: false,
      error: "moderation_scope_missing",
    });
    expect(values.get("session")).toBe(before);
    await expect(auth.credentials()).resolves.toMatchObject({ accessToken: "access-one" });
  });

  it("does not replace a token that powers the elevated opt-in with one that lacks its scopes", async () => {
    const { auth, fetch, signIn, openExternal, whenStatus } = fixture();
    granting(GRANTED)(fetch);
    await signIn();
    await auth.setElevated(true);
    await auth.setModeration(true);
    // Twitch returns the moderation scopes but not the elevated ones the session already relies on.
    fetch.mockResolvedValueOnce(response(tokens("upgrade"))).mockResolvedValueOnce(response(identity({ scopes: MODERATION_GRANTED })));
    dispatch({ state: lastRequest(openExternal).get("state"), code: "upgrade-code" });
    expect(await whenStatus((status) => !status.pending)).toMatchObject({ elevated: true, moderation: false });
    await expect(auth.credentials()).resolves.toMatchObject({ accessToken: "access-one" });
  });

  it("restores the persisted opt-in after a restart, and reports it off when validation finds the scopes missing", async () => {
    const saved = storage();
    const first = fixture(saved);
    granting(ALL)(first.fetch);
    await first.signIn();
    await first.auth.setModeration(true);
    first.auth.dispose();

    const second = fixture(saved);
    granting(ALL)(second.fetch);
    expect(second.auth.status().moderation).toBe(false);
    expect(await second.auth.start()).toMatchObject({ moderation: true, account: { id: "123" } });
    expect(second.openExternal).not.toHaveBeenCalled();
    second.auth.dispose();

    const third = fixture(saved);
    granting(SCOPES)(third.fetch);
    const started = await third.auth.start();
    expect(started).toMatchObject({ moderation: false, moderationGranted: false, account: { id: "123" } });
    expect(started).not.toHaveProperty("error");
    await expect(third.auth.credentials()).resolves.toMatchObject({ userId: "123" });
  });

  it("requires a verified account, ignores a second request while a login is pending, and cancels only its own upgrade", async () => {
    const signedOut = fixture();
    expect(await signedOut.auth.setModeration(true)).toMatchObject({ account: null, moderation: false, error: "not_signed_in" });
    expect(signedOut.openExternal).not.toHaveBeenCalled();

    const { auth, fetch, signIn, openExternal } = fixture();
    granting(SCOPES)(fetch);
    await signIn();
    await auth.setModeration(true);
    expect(openExternal).toHaveBeenCalledTimes(2);
    await auth.setModeration(true);
    await auth.setElevated(true);
    expect(openExternal).toHaveBeenCalledTimes(2);

    // Turning the other opt-in off leaves this upgrade running; turning this one off cancels it.
    expect(await auth.setElevated(false)).toMatchObject({ pending: true });
    expect(await auth.setModeration(false)).toMatchObject({ pending: false, moderation: false });
  });
});

describe("Twitch session security", () => {
  it("keeps basic_text sessions out of disk storage even when encryption is reported available", async () => {
    const saved = storage("basic_text");
    const { auth, signIn } = fixture(saved);
    expect(await signIn()).toMatchObject({ sessionOnly: true, account: { id: "123" } });
    expect(saved.safeStorage.encryptString).not.toHaveBeenCalled();
    expect(saved.store.set).not.toHaveBeenCalled();
    await auth.logout();
    await expect(auth.credentials()).rejects.toMatchObject({ code: "not_signed_in" });
  });

  it("encrypts persistence and validates the stored identity before restoring it, without relaunching the browser", async () => {
    const saved = storage();
    const first = fixture(saved);
    await first.signIn();
    expect(saved.safeStorage.encryptString).toHaveBeenCalledWith(expect.stringContaining("refresh-one"));
    expect(JSON.stringify(saved.store.set.mock.calls)).not.toMatch(/access-one|refresh-one|example/);
    first.auth.dispose();

    const { auth, fetch, openExternal, calls } = fixture(saved);
    const validation = deferred();
    fetch.mockReturnValueOnce(validation.promise);
    const starting = auth.start();
    expect(auth.status().account).toBeNull();
    const credentials = auth.credentials();
    validation.resolve(response(identity({ login: "renamed" })));
    expect(await starting).toMatchObject({ account: { id: "123", login: "renamed" } });
    expect(await credentials).toMatchObject({ accessToken: "access-one", userId: "123" });
    expect(calls("validate")[0].headers.authorization).toBe("OAuth access-one");
    expect(calls("validate")).toHaveLength(1);
    expect(openExternal).not.toHaveBeenCalled();
    expect(http.servers).toHaveLength(1);
  });

  it.each([
    [{ client_id: "another-client" }, "client_mismatch"],
    [{ user_id: "456" }, "account_mismatch"],
    [{ scopes: ["user:read:chat"] }, "scope_missing"],
  ])("rejects a stored account if Twitch's startup validation returns %j", async (overrides, error) => {
    const saved = storage();
    const first = fixture(saved);
    await first.signIn();
    first.auth.dispose();
    const { auth, fetch } = fixture(saved);
    fetch.mockResolvedValueOnce(response(identity(overrides)));
    expect(await auth.start()).toMatchObject({ account: null, error });
    await expect(auth.credentials()).rejects.toMatchObject({ code: "not_signed_in" });
    expect(saved.values.size).toBe(0);
  });

  it("validates hourly, signs out when Twitch invalidates both tokens, and does not retry signed out", async () => {
    vi.useFakeTimers();
    const { auth, signIn, fetch, calls } = fixture();
    await signIn();
    fetch.mockResolvedValueOnce(response(null, 401)).mockResolvedValueOnce(response(null, 400));
    await vi.advanceTimersByTimeAsync(HOUR - 1);
    expect(calls("validate")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls("validate")).toHaveLength(2);
    expect(auth.status()).toMatchObject({ account: null, error: "session_expired" });
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(calls("validate")).toHaveLength(2);
  });

  it("shares concurrent refreshes and restores the rotated session after restarting", async () => {
    const saved = storage();
    const { auth, fetch, signIn, calls } = fixture(saved);
    await signIn();
    const exchange = deferred();
    fetch.mockReturnValueOnce(exchange.promise);
    const refreshing = auth.refresh();
    const alsoRefreshing = auth.refresh();
    const credentials = auth.credentials();
    exchange.resolve(response(tokens("rotated")));
    await Promise.all([refreshing, alsoRefreshing]);
    expect(await credentials).toMatchObject({ accessToken: "access-rotated" });
    expect(calls("token")).toHaveLength(2);
    expect(Object.fromEntries(calls("token")[1].body)).toEqual({
      client_id: "public-client",
      grant_type: "refresh_token",
      refresh_token: "refresh-one",
    });
    auth.dispose();

    const afterRestart = fixture(saved);
    await afterRestart.auth.start();
    expect(await afterRestart.auth.credentials()).toMatchObject({ accessToken: "access-rotated" });
    await afterRestart.auth.refresh();
    expect(afterRestart.calls("token")[0].body.get("refresh_token")).toBe("refresh-rotated");
  });

  it("keeps a rotated session after temporary validation failure without exposing the unverified token", async () => {
    const { auth, fetch, signIn, calls } = fixture();
    await signIn();
    fetch.mockResolvedValueOnce(response(tokens("rotated"))).mockResolvedValueOnce(response(null, 503));
    await expect(auth.refresh()).rejects.toMatchObject({ code: "network" });
    expect(auth.status().account).toBeNull();

    fetch.mockResolvedValueOnce(response(null, 503));
    await expect(auth.credentials()).rejects.toMatchObject({ code: "not_signed_in" });

    expect(await auth.credentials()).toMatchObject({ accessToken: "access-rotated" });
    expect(calls("token")).toHaveLength(2);
  });

  it("retries a stored session's validation soon after a temporary failure at startup, and stops on logout", async () => {
    const saved = storage();
    const first = fixture(saved);
    await first.signIn();
    first.auth.dispose();
    vi.useFakeTimers();
    const { auth, fetch, calls } = fixture(saved);
    fetch.mockResolvedValueOnce(response(null, 503)).mockResolvedValueOnce(response(null, 503));
    expect((await auth.start()).account).toBeNull();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls("validate")).toHaveLength(2);
    expect(auth.status().account).toBeNull();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls("validate")).toHaveLength(3);
    expect(auth.status().account).toMatchObject({ id: "123" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls("validate")).toHaveLength(3);

    fetch.mockResolvedValueOnce(response(null, 503));
    await vi.advanceTimersByTimeAsync(HOUR - 60_000);
    expect(calls("validate")).toHaveLength(4);
    await auth.logout();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(calls("validate")).toHaveLength(4);
  });

  it("does not restore a rotated session when its validation finishes after logout", async () => {
    const { auth, fetch, signIn, calls, values } = fixture();
    await signIn();
    const validating = deferred();
    const validation = deferred();
    fetch.mockResolvedValueOnce(response(tokens("rotated"))).mockImplementationOnce(() => {
      validating.resolve();
      return validation.promise;
    });
    const refreshing = auth.refresh();
    await validating.promise;
    await auth.logout();

    validation.resolve(response(identity()));
    await expect(refreshing).rejects.toMatchObject({ code: "not_signed_in" });
    expect(calls("revoke").map(({ body }) => body.get("token"))).toEqual(["access-one", "access-rotated"]);
    expect(auth.status().account).toBeNull();
    expect(values.size).toBe(0);
  });

  it("clears the session immediately on logout and revokes an access token issued by a late refresh", async () => {
    const { auth, fetch, signIn, calls, values } = fixture();
    await signIn();
    const exchange = deferred();
    fetch.mockReturnValueOnce(exchange.promise);
    const refreshing = auth.refresh();
    const signedOut = auth.logout();
    expect(auth.status().account).toBeNull();
    expect(values.size).toBe(0);
    await signedOut;
    exchange.resolve(response(tokens("late")));
    await expect(refreshing).rejects.toMatchObject({ code: "not_signed_in" });
    expect(calls("revoke").map(({ body }) => body.get("token"))).toEqual(["access-one", "access-late"]);
    expect(calls("validate")).toHaveLength(1);
    expect(auth.status().account).toBeNull();
    expect(values.size).toBe(0);
  });
});

describe("Twitch auth diagnostics", () => {
  const withEvents = (options = {}) => {
    const events = [];
    return { events, ...fixture({ onDiagnostic: (event) => events.push(event), ...options }) };
  };
  const secrets = /access-|refresh-|callback-code|example|123|public-client|localhost|state=|private detail/;

  it("reports a successful login by code only, with no account, token or OAuth value", async () => {
    const { events, signIn } = withEvents();
    await signIn();
    expect(events).toEqual([{ phase: "login", outcome: "ok" }]);
    expect(JSON.stringify(events)).not.toMatch(secrets);
  });

  it("reports a denied login, a busy port, a failed browser launch and a timeout, but not a user cancel", async () => {
    vi.useFakeTimers();
    const denied = withEvents();
    const query = await denied.begin();
    dispatch({ state: query.get("state"), error: "access_denied", error_description: "private detail" });
    expect(denied.events).toEqual([{ phase: "login", outcome: "denied" }]);

    const cancelled = withEvents();
    await cancelled.begin();
    await cancelled.auth.cancel();
    expect(cancelled.events).toEqual([]);

    http.portBusy = true;
    const busy = withEvents();
    await busy.auth.login();
    expect(busy.events).toEqual([{ phase: "login", outcome: "port_in_use" }]);
    http.portBusy = false;

    const browser = withEvents();
    browser.openExternal.mockRejectedValue(new Error("not public"));
    await browser.auth.login();
    expect(browser.events).toEqual([{ phase: "login", outcome: "browser_failed" }]);

    const slow = withEvents();
    await slow.begin();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(slow.events).toEqual([{ phase: "login", outcome: "timeout" }]);
    for (const { events } of [denied, cancelled, busy, browser, slow]) {
      expect(JSON.stringify(events)).not.toMatch(secrets);
    }
  });

  it("reports a failed code exchange by code only", async () => {
    const { events, begin, fetch, whenStatus } = withEvents();
    const params = await begin();
    fetch.mockResolvedValueOnce(response({ message: "bad code callback-code" }, 400));
    dispatch({ state: params.get("state"), code: "callback-code" });
    await whenStatus((status) => status.error === "exchange_failed");
    expect(events).toEqual([{ phase: "login", outcome: "exchange_failed" }]);
    expect(JSON.stringify(events)).not.toMatch(/bad code|callback-code/);
  });

  it("reports a startup validation failure each time it fails and one recovery when it succeeds", async () => {
    const saved = storage();
    const first = fixture(saved);
    await first.signIn();
    first.auth.dispose();
    vi.useFakeTimers();
    const { auth, fetch, events } = withEvents(saved);
    fetch.mockResolvedValueOnce(response(null, 503)).mockResolvedValueOnce(response(null, 503));
    await auth.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(auth.status().account).toMatchObject({ id: "123" });
    expect(events).toEqual([
      { phase: "validate", outcome: "network", status: 503 },
      { phase: "validate", outcome: "network", status: 503 },
      { phase: "validate", outcome: "ok", recovered: true },
    ]);
    // A later healthy hourly validation is silent.
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(events).toHaveLength(3);
  });

  it("reports a session Twitch invalidated, as a validation failure with the identity problem", async () => {
    vi.useFakeTimers();
    const { auth, signIn, fetch, events } = withEvents();
    await signIn();
    events.length = 0;
    fetch.mockResolvedValueOnce(response(identity({ client_id: "someone-elses-client" })));
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(auth.status()).toMatchObject({ account: null });
    expect(events).toEqual([{ phase: "validate", outcome: "client_mismatch" }]);
    expect(JSON.stringify(events)).not.toMatch(/someone-elses-client/);
  });

  it("reports a refresh failure once, not again as the validation that follows", async () => {
    const { auth, signIn, fetch, events } = withEvents();
    await signIn();
    events.length = 0;
    fetch.mockResolvedValueOnce(response(tokens("rotated"))).mockResolvedValueOnce(response(null, 503));
    await expect(auth.refresh()).rejects.toMatchObject({ code: "network" });
    expect(events).toEqual([{ phase: "refresh", outcome: "network", status: 503 }]);
  });

  it("reports an expired refresh token as a refresh failure", async () => {
    const { auth, signIn, fetch, events } = withEvents();
    await signIn();
    events.length = 0;
    fetch.mockResolvedValueOnce(response(null, 401));
    await expect(auth.refresh()).rejects.toMatchObject({ code: "session_expired" });
    expect(events).toEqual([{ phase: "refresh", outcome: "session_expired", status: 401 }]);
  });

  it("reports a temporary refresh failure and then one recovery, and stays silent for healthy refreshes", async () => {
    const { auth, signIn, fetch, events } = withEvents();
    await signIn();
    events.length = 0;
    fetch.mockResolvedValueOnce(response(null, 503));
    await expect(auth.refresh()).rejects.toMatchObject({ code: "network" });
    fetch.mockResolvedValueOnce(response(tokens("next"))).mockResolvedValueOnce(response(identity()));
    await auth.refresh();
    fetch.mockResolvedValueOnce(response(tokens("again"))).mockResolvedValueOnce(response(identity()));
    await auth.refresh();
    expect(events).toEqual([
      { phase: "refresh", outcome: "network", status: 503 },
      { phase: "refresh", outcome: "ok", recovered: true },
    ]);
  });

  it("does not report a refresh that a logout interrupted", async () => {
    const { auth, signIn, fetch, events } = withEvents();
    await signIn();
    events.length = 0;
    const exchange = deferred();
    fetch.mockReturnValueOnce(exchange.promise);
    const refreshing = auth.refresh();
    await auth.logout();
    exchange.resolve(response(tokens("late")));
    await expect(refreshing).rejects.toMatchObject({ code: "not_signed_in" });
    expect(events).toEqual([]);
  });

  it("is not affected by a throwing diagnostic callback", async () => {
    const { auth, signIn } = fixture({
      onDiagnostic: () => {
        throw new Error("diagnostics down");
      },
    });
    await signIn();
    expect(auth.status().account).toMatchObject({ id: "123" });
  });
});
