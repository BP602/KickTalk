// @vitest-environment node
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const { createRealtimeSessionProvider } = createRequire(import.meta.url)("../src/main/services/kickRealtimeSession.cjs");

const makeStore = (values = {}) => {
  const data = { ...values };
  return {
    data,
    get: (key) => data[key],
  };
};

const okResponse = (body) => ({ ok: true, status: 200, json: async () => body });
const errorResponse = (status) => ({ ok: false, status, json: async () => ({}) });

describe("createRealtimeSessionProvider", () => {
  it("resolves to an empty identity without any request when the user is signed out", async () => {
    const fetchImpl = vi.fn();
    const provider = createRealtimeSessionProvider(makeStore(), fetchImpl);

    await expect(provider()).resolves.toEqual({});
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects with an incomplete-auth error when only one credential is stored", async () => {
    const fetchImpl = vi.fn();
    const provider = createRealtimeSessionProvider(makeStore({ SESSION_TOKEN: "tok" }), fetchImpl);

    await expect(provider()).rejects.toMatchObject({ reason: "realtime_auth_incomplete", fatal: true });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends both credentials to the Kick user endpoint and returns the numeric account id", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okResponse({ id: 4242 }));
    const provider = createRealtimeSessionProvider(
      makeStore({ SESSION_TOKEN: "tok", KICK_SESSION: "sess" }),
      fetchImpl,
    );

    await expect(provider()).resolves.toEqual({ token: "tok", session: "sess", userId: 4242 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://kick.com/api/v1/user");
    expect(init.headers).toMatchObject({ authorization: "Bearer tok", "x-xsrf-token": "sess" });
    expect(init.redirect).toBe("error");
  });

  it("accepts the account id when Kick nests it under data", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okResponse({ data: { id: 77 } }));
    const provider = createRealtimeSessionProvider(
      makeStore({ SESSION_TOKEN: "tok", KICK_SESSION: "sess" }),
      fetchImpl,
    );

    await expect(provider()).resolves.toMatchObject({ userId: 77 });
  });

  it("reuses the resolved identity for the same credentials and refetches after they change", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(okResponse({ id: 1 }))
      .mockResolvedValueOnce(okResponse({ id: 2 }));
    const store = makeStore({ SESSION_TOKEN: "tok", KICK_SESSION: "sess" });
    const provider = createRealtimeSessionProvider(store, fetchImpl);

    await expect(provider()).resolves.toMatchObject({ userId: 1 });
    await expect(provider()).resolves.toMatchObject({ userId: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    store.data.SESSION_TOKEN = "rotated";
    await expect(provider()).resolves.toMatchObject({ token: "rotated", userId: 2 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("forgets the cached identity on sign-out so the next sign-in with the same credentials is verified again", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okResponse({ id: 9 }));
    const store = makeStore({ SESSION_TOKEN: "tok", KICK_SESSION: "sess" });
    const provider = createRealtimeSessionProvider(store, fetchImpl);

    await provider();
    store.data.SESSION_TOKEN = undefined;
    store.data.KICK_SESSION = undefined;
    await expect(provider()).resolves.toEqual({});

    store.data.SESSION_TOKEN = "tok";
    store.data.KICK_SESSION = "sess";
    await provider();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("reports a rejected session as fatal auth denial on 401 and 403", async () => {
    for (const status of [401, 403]) {
      const provider = createRealtimeSessionProvider(
        makeStore({ SESSION_TOKEN: "tok", KICK_SESSION: "sess" }),
        vi.fn().mockResolvedValue(errorResponse(status)),
      );
      await expect(provider()).rejects.toMatchObject({ reason: "realtime_auth_denied", code: status, fatal: true });
    }
  });

  it("treats rate limiting and server errors as retryable identity failures, not fatal", async () => {
    for (const status of [429, 503]) {
      const provider = createRealtimeSessionProvider(
        makeStore({ SESSION_TOKEN: "tok", KICK_SESSION: "sess" }),
        vi.fn().mockResolvedValue(errorResponse(status)),
      );
      await expect(provider()).rejects.toMatchObject({ reason: "realtime_identity_unavailable", code: status, fatal: false });
    }
  });

  it("reports a transport failure as a non-fatal network error", async () => {
    const provider = createRealtimeSessionProvider(
      makeStore({ SESSION_TOKEN: "tok", KICK_SESSION: "sess" }),
      vi.fn().mockRejectedValue(new Error("socket hang up")),
    );

    await expect(provider()).rejects.toMatchObject({ reason: "realtime_identity_network_error", fatal: false });
  });

  it("rejects a response whose account id is not a positive safe integer", async () => {
    for (const body of [{ id: "4242" }, { id: 0 }, { id: -3 }, { id: 1.5 }, {}]) {
      const provider = createRealtimeSessionProvider(
        makeStore({ SESSION_TOKEN: "tok", KICK_SESSION: "sess" }),
        vi.fn().mockResolvedValue(okResponse(body)),
      );
      await expect(provider()).rejects.toMatchObject({ reason: "realtime_identity_unavailable" });
    }
  });

  it("rejects a response body that is not JSON", async () => {
    const provider = createRealtimeSessionProvider(
      makeStore({ SESSION_TOKEN: "tok", KICK_SESSION: "sess" }),
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => { throw new SyntaxError("bad json"); } }),
    );

    await expect(provider()).rejects.toMatchObject({ reason: "realtime_identity_invalid_response" });
  });
});
