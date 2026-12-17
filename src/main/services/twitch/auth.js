import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { ELEVATED_SCOPES } from "./subscriptionTypes.js";

const OAUTH = "https://id.twitch.tv/oauth2/";
const SESSION_KEY = "session";
const HOUR = 60 * 60 * 1000;
const SECURE_LINUX_BACKENDS = new Set(["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"]);

export const TWITCH_SCOPES = Object.freeze(["user:read:chat", "user:write:chat"]);
// Requested only by the "Moderation actions" opt-in, never by the normal sign-in. `user:read:moderated_channels`
// (Get Moderated Channels) is shared with ELEVATED_SCOPES; a combined request lists it once.
export const MODERATION_SCOPES = Object.freeze([
  "moderator:manage:banned_users",
  "moderator:manage:chat_messages",
  "user:read:moderated_channels",
]);

const authError = (code, status) => Object.assign(new Error(code), { code, status });
const nonempty = (value) => typeof value === "string" && value.length > 0;
const userId = (value) => typeof value === "string" && /^[1-9]\d*$/.test(value);
const hasScopes = (scopes) => Array.isArray(scopes) && TWITCH_SCOPES.every((scope) => scopes.includes(scope));
const hasElevatedScopes = (scopes) => Array.isArray(scopes) && ELEVATED_SCOPES.every((scope) => scopes.includes(scope));
const hasModerationScopes = (scopes) => Array.isArray(scopes) && MODERATION_SCOPES.every((scope) => scopes.includes(scope));

function loopbackRedirect(uri) {
  try {
    const url = new URL(uri);
    if (
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1") &&
      url.port &&
      url.pathname !== "/" &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password
    )
      return url;
  } catch {
    // Missing or malformed build configuration disables the feature.
  }
  return null;
}

function callbackPage(res, status, message) {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'",
    connection: "close",
  });
  res.end(message);
}

export function createTwitchAuth({
  clientId,
  redirectUri,
  openExternal,
  safeStorage,
  store,
  onChange,
  // Receives `{ phase, outcome, status?, recovered? }`: an auth code or "ok", never an account, token or message.
  onDiagnostic,
  fetch: fetchImpl = globalThis.fetch,
  platform = process.platform,
  loginTimeoutMs = 5 * 60 * 1000,
  validateIntervalMs = HOUR,
  validateRetryMs = 30_000,
}) {
  const redirect = loopbackRedirect(redirectUri);
  const configured = nonempty(clientId) && Boolean(redirect);
  let started = false;
  let disposed = false;
  let storageFailed = false;
  let session = null;
  let attempt = null;
  let error;
  let validationTimer;
  let retryTimer;
  let checking;
  let refreshing;
  let lastStatus;
  // Phases whose last background attempt failed, so only the recovery is reported. Errors a phase already
  // reported are not reported again by the phase that awaited it.
  const failing = new Set();
  const reported = new WeakSet();

  function diagnose(phase, outcome, status) {
    try {
      if (outcome === "ok") {
        const recovered = failing.delete(phase);
        if ((phase === "validate" || phase === "refresh") && !recovered) return;
        if (phase === "login" || phase === "upgrade") failing.clear();
        onDiagnostic?.({ phase, outcome, ...(recovered && { recovered: true }) });
        return;
      }
      failing.add(phase);
      onDiagnostic?.({ phase, outcome: typeof outcome === "string" ? outcome : "other", ...(status && { status }) });
    } catch {
      // Diagnostics must not change an auth transition.
    }
  }

  function secureStorage() {
    try {
      return Boolean(
        safeStorage?.isEncryptionAvailable() &&
          (platform !== "linux" || SECURE_LINUX_BACKENDS.has(safeStorage.getSelectedStorageBackend())),
      );
    } catch {
      return false;
    }
  }

  function status() {
    return {
      configured,
      account: !disposed && session?.verified ? { ...session.account } : null,
      pending: Boolean(attempt),
      // The user's opt-in to streamer and moderator events, effective only while Twitch has granted every scope for it.
      elevated: !disposed && Boolean(session?.verified && session.elevated && session.elevatedGranted),
      // The user's opt-in to moderation actions, effective only while Twitch has granted every scope for it.
      moderation: !disposed && Boolean(session?.verified && session.moderation && session.moderationGranted),
      moderationGranted: !disposed && Boolean(session?.verified && session.moderationGranted),
      sessionOnly: storageFailed || !secureStorage(),
      ...(error ? { error } : {}),
    };
  }

  function emit() {
    if (disposed) return;
    const snapshot = status();
    const key = JSON.stringify(snapshot);
    if (key === lastStatus) return;
    lastStatus = key;
    try {
      onChange?.(snapshot);
    } catch {
      // A renderer going away must not roll back an auth transition.
    }
  }

  function eraseSession() {
    try {
      store.delete(SESSION_KEY);
    } catch {
      storageFailed = true;
    }
  }

  function saveSession({ accessToken, refreshToken, expiresAt, account, elevated, moderation }) {
    if (!secureStorage()) {
      eraseSession();
      return;
    }
    try {
      const secret = JSON.stringify({
        clientId,
        accessToken,
        refreshToken,
        expiresAt,
        account,
        elevated: elevated === true,
        moderation: moderation === true,
      });
      store.set(SESSION_KEY, safeStorage.encryptString(secret).toString("base64"));
      storageFailed = false;
    } catch {
      storageFailed = true;
      eraseSession();
    }
  }

  function readSession() {
    if (!secureStorage()) return null;
    try {
      const blob = store.get(SESSION_KEY);
      if (blob === undefined) return null;
      const saved = JSON.parse(safeStorage.decryptString(Buffer.from(blob, "base64")));
      if (
        saved.clientId === clientId &&
        nonempty(saved.accessToken) &&
        nonempty(saved.refreshToken) &&
        Number.isFinite(saved.expiresAt) &&
        userId(saved.account?.id) &&
        nonempty(saved.account.login)
      ) {
        return { ...saved, elevated: saved.elevated === true, moderation: saved.moderation === true, verified: false };
      }
    } catch {
      // A stale or unreadable ciphertext must not be used to contact Twitch.
    }
    eraseSession();
    return null;
  }

  async function request(endpoint, init) {
    try {
      return await fetchImpl(OAUTH + endpoint, { ...init, redirect: "error", signal: AbortSignal.timeout(15_000) });
    } catch {
      throw authError("network");
    }
  }

  function post(endpoint, fields) {
    return request(endpoint, {
      method: "POST",
      body: new URLSearchParams({ client_id: clientId, ...fields }),
    });
  }

  async function json(response, errorCode) {
    try {
      return await response.json();
    } catch {
      throw authError(errorCode, response.status);
    }
  }

  async function revoke(token) {
    // Twitch's revoke endpoint accepts access tokens, not refresh tokens. Always
    // erase the local refresh token even if revocation is unavailable.
    if (token) await post("revoke", { token }).catch(() => undefined);
  }

  async function validateToken(token) {
    const res = await request("validate", { headers: { authorization: `OAuth ${token}` } });
    if (res.status === 401) return null;
    if (!res.ok) throw authError("network", res.status);
    return (await json(res, "network")) ?? {};
  }

  function identityError(identity, expectedAccount) {
    if (!identity) return "revoked";
    if (identity.client_id !== clientId) return "client_mismatch";
    if (
      !userId(identity.user_id) ||
      !nonempty(identity.login) ||
      (expectedAccount && identity.user_id !== expectedAccount.id)
    )
      return "account_mismatch";
    if (!hasScopes(identity.scopes)) return "scope_missing";
    return undefined;
  }

  function updateIdentity(target, identity) {
    target.account = { id: identity.user_id, login: identity.login };
    if (Number.isFinite(identity.expires_in) && identity.expires_in >= 0) {
      target.expiresAt = Date.now() + identity.expires_in * 1000;
    }
    target.elevatedGranted = hasElevatedScopes(identity.scopes);
    target.moderationGranted = hasModerationScopes(identity.scopes);
    target.verified = true;
    saveSession(target);
  }

  function tokenPair(body) {
    if (
      !nonempty(body?.access_token) ||
      !nonempty(body.refresh_token) ||
      !Number.isFinite(body.expires_in) ||
      body.expires_in <= 0
    )
      return null;
    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      expiresAt: Date.now() + body.expires_in * 1000,
    };
  }

  function clearSession(reason) {
    const token = session?.accessToken;
    session = null;
    error = reason;
    clearInterval(validationTimer);
    clearTimeout(retryTimer);
    eraseSession();
    return token;
  }

  async function rotate(target) {
    const res = await post("token", { grant_type: "refresh_token", refresh_token: target.refreshToken });
    if (!res.ok) {
      if (session === target && (res.status === 400 || res.status === 401)) {
        clearSession("session_expired");
        emit();
        throw authError("session_expired", res.status);
      }
      throw authError("network", res.status);
    }
    const body = await json(res, "network");
    const tokens = tokenPair(body);
    if (session !== target || !tokens) {
      // Logout or a replacement session may have raced the rotation. Revoke
      // the newly issued token too, never resurrect or overwrite the session.
      if (nonempty(body?.access_token)) await revoke(body.access_token);
      throw authError(session !== target ? "not_signed_in" : "network");
    }

    if (disposed) {
      saveSession({ ...tokens, account: target.account, elevated: target.elevated, moderation: target.moderation });
      return status();
    }

    let identity;
    try {
      identity = await validateToken(tokens.accessToken);
    } catch (cause) {
      if (session !== target) await revoke(tokens.accessToken);
      else {
        // Keep the rotated refresh token even if validation is temporarily
        // unavailable, but never hand out the new access token unverified.
        Object.assign(target, tokens, { verified: false });
        saveSession(target);
        emit();
        retryValidation(target);
      }
      throw cause;
    }
    if (session !== target) {
      await revoke(tokens.accessToken);
      throw authError("not_signed_in");
    }
    const problem = identityError(identity, target.account);
    if (problem) {
      const previousToken = clearSession(problem);
      emit();
      await Promise.all([revoke(tokens.accessToken), previousToken !== tokens.accessToken && revoke(previousToken)]);
      throw authError(problem);
    }
    Object.assign(target, tokens);
    updateIdentity(target, identity);
    emit();
    return status();
  }

  function refresh() {
    const target = session;
    if (!target || disposed) return Promise.reject(authError("not_signed_in"));
    if (refreshing?.target === target) return refreshing.run;
    const run = rotate(target).finally(() => {
      if (refreshing?.run === run) refreshing = undefined;
    });
    // Attached before any caller awaits `run`, so a refresh failure is reported here and not again as a validation failure.
    run.then(
      () => diagnose("refresh", "ok"),
      (cause) => {
        if (cause && typeof cause === "object") reported.add(cause);
        // A logout racing the rotation is not a refresh fault.
        if (cause?.code !== "not_signed_in") diagnose("refresh", cause?.code, cause?.status);
      },
    );
    refreshing = { target, run };
    return run;
  }

  async function check(target) {
    if (refreshing?.target === target) return refreshing.run;
    const token = target.accessToken;
    const identity = await validateToken(token);
    if (session !== target || disposed) return;
    if (refreshing?.target === target) return refreshing.run;
    if (target.accessToken !== token) return;
    if (!identity) {
      // A rejected token can be expired rather than revoked. Try one refresh.
      target.verified = false;
      try {
        await refresh();
      } finally {
        emit();
      }
      return;
    }
    const problem = identityError(identity, target.account);
    if (problem) {
      const rejected = clearSession(problem);
      emit();
      diagnose("validate", problem);
      await revoke(rejected);
      return;
    }
    updateIdentity(target, identity);
    emit();
    diagnose("validate", "ok");
  }

  function validateSession() {
    const target = session;
    if (!target || disposed) return;
    if (checking?.target === target) return checking.run;
    const run = check(target)
      .catch((cause) => {
        // The failure is not surfaced to callers, so record it; the unverified session retries below.
        if (!reported.has(cause)) diagnose("validate", cause?.code, cause?.status);
      })
      .finally(() => {
        if (checking?.run === run) checking = undefined;
        retryValidation(target);
      });
    checking = { target, run };
    return run;
  }

  // An unverified session reads as signed out, so a temporary validation failure must not wait for the hourly check.
  function retryValidation(target) {
    clearTimeout(retryTimer);
    if (session !== target || disposed || target.verified) return;
    retryTimer = setTimeout(validateSession, validateRetryMs);
    retryTimer.unref?.();
  }

  function scheduleValidation() {
    clearInterval(validationTimer);
    clearTimeout(retryTimer);
    validationTimer = setInterval(validateSession, validateIntervalMs);
    validationTimer.unref?.();
  }

  async function start() {
    if (!started && !disposed) {
      started = true;
      if (configured && !session && !attempt) session = readSession();
      if (session) {
        scheduleValidation();
        await validateSession();
      }
      emit();
    }
    return status();
  }

  async function credentials() {
    const target = session;
    if (!target || disposed) throw authError("not_signed_in");
    if (refreshing?.target === target) await refreshing.run;
    else if (!target.verified) await validateSession();
    if (target.verified && target.expiresAt - 60_000 <= Date.now() && session === target) await refresh();
    if (session !== target || disposed || !target.verified) throw authError("not_signed_in");
    return { clientId, accessToken: target.accessToken, userId: target.account.id };
  }

  function finishAttempt(target, reason) {
    if (attempt !== target) return false;
    attempt = null;
    clearTimeout(target.timer);
    // close() stops accepting new sockets synchronously. A listen still in
    // progress closes in its listening callback instead.
    if (target.server?.listening) target.server.close();
    error = reason;
    return true;
  }

  function failAttempt(target, reason) {
    if (!finishAttempt(target, reason)) return;
    emit();
    // A cancel passes no reason and is not a failure.
    if (reason) diagnose(target.upgradeSession ? "upgrade" : "login", reason);
  }

  async function exchange(target, code) {
    const { upgradeSession } = target;
    const discard = (token) => {
      // A rejected upgrade must not revoke the token that still powers the current session.
      if (!upgradeSession || token !== session?.accessToken) return revoke(token);
    };
    let body;
    try {
      const res = await post("token", {
        code,
        code_verifier: target.verifier,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
      });
      if (!res.ok) throw authError("exchange_failed", res.status);
      body = await json(res, "exchange_failed");
      const tokens = tokenPair(body);
      if (!tokens) throw authError("exchange_failed");
      if (attempt !== target) return discard(tokens.accessToken);
      const identity = await validateToken(tokens.accessToken);
      const problem = identityError(identity, upgradeSession?.account);
      if (problem) throw authError(problem);
      if (upgradeSession) {
        if (session !== upgradeSession) throw authError("not_signed_in");
        // A partial grant must not replace a token that still powers the other opt-in.
        if ((target.upgrade === "elevated" || (upgradeSession.elevated && upgradeSession.elevatedGranted)) &&
            !hasElevatedScopes(identity.scopes)) {
          throw authError("elevated_scope_missing");
        }
        if ((target.upgrade === "moderation" || (upgradeSession.moderation && upgradeSession.moderationGranted)) &&
            !hasModerationScopes(identity.scopes)) {
          throw authError("moderation_scope_missing");
        }
      }
      if (!finishAttempt(target)) return discard(tokens.accessToken);
      diagnose(upgradeSession ? "upgrade" : "login", "ok");
      // Same-account re-login shares a grant; only retire the old token for a different account.
      const replaced = session && session.account.id !== identity.user_id ? session.accessToken : undefined;
      // An upgrade keeps the other opt-in as it stands now, so turning it off meanwhile is respected.
      const optedIn = (name) =>
        upgradeSession ? target.upgrade === name || upgradeSession[name] === true : target[name];
      session = { ...tokens, elevated: optedIn("elevated"), moderation: optedIn("moderation") };
      updateIdentity(session, identity);
      scheduleValidation();
      emit();
      await revoke(replaced);
    } catch (cause) {
      const reason = cause?.code;
      failAttempt(target, !reason || reason === "revoked" ? "exchange_failed" : reason);
      if (nonempty(body?.access_token)) await discard(body.access_token);
    }
  }

  function callback(target, req, res) {
    const reject = (status) => callbackPage(res, status, "Invalid Twitch callback. Return to KickTalk.");
    if (req.method !== "GET") return reject(405);
    if (req.headers.host?.toLowerCase() !== redirect.host) return reject(400);
    const queryAt = req.url.indexOf("?");
    const pathname = queryAt < 0 ? req.url : req.url.slice(0, queryAt);
    if (pathname !== redirect.pathname) return reject(404);
    const query = new URLSearchParams(queryAt < 0 ? "" : req.url.slice(queryAt + 1));
    const states = query.getAll("state");
    if (
      attempt !== target ||
      target.used ||
      states.length !== 1 ||
      Buffer.byteLength(states[0]) !== target.state.length ||
      !timingSafeEqual(Buffer.from(states[0]), Buffer.from(target.state))
    )
      return reject(400);

    target.used = true;
    const errors = query.getAll("error");
    const codes = query.getAll("code");
    if (errors.length || codes.length !== 1 || !codes[0]) {
      reject(400);
      failAttempt(
        target,
        errors.length === 1 && errors[0] === "access_denied" && !codes.length ? "denied" : "authorization_failed",
      );
      return;
    }
    callbackPage(res, 200, "You can close this tab and check your sign-in in KickTalk.");
    void exchange(target, codes[0]);
  }

  // An upgrade (`"elevated"` or `"moderation"`) re-prompts consent for the signed-in account. Every request asks
  // for the union of the opt-ins that are on, so enabling one never drops the other, and a plain login keeps
  // asking for them while they are on.
  async function beginLogin(upgradeSession, upgrade) {
    if (disposed || attempt) return status();
    if (!configured) {
      error = "not_configured";
      emit();
      diagnose(upgradeSession ? "upgrade" : "login", "not_configured");
      return status();
    }

    const target = {
      state: randomBytes(32).toString("base64url"),
      verifier: randomBytes(64).toString("base64url"),
      used: false,
      upgradeSession,
      upgrade,
      elevated: upgrade === "elevated" || session?.elevated === true,
      moderation: upgrade === "moderation" || session?.moderation === true,
    };
    attempt = target;
    error = undefined;
    target.timer = setTimeout(() => failAttempt(target, "timeout"), loginTimeoutMs);
    target.timer.unref?.();
    emit();
    if (attempt !== target) return status();

    try {
      await new Promise((resolve, reject) => {
        const server = createServer(
          { headersTimeout: 10_000, requestTimeout: 10_000, connectionsCheckingInterval: 1000 },
          (req, res) => callback(target, req, res),
        );
        target.server = server;
        server.on("error", (cause) => {
          reject(cause);
          failAttempt(target, cause.code === "EADDRINUSE" ? "port_in_use" : "listen_failed");
        });
        server.listen({ host: "127.0.0.1", port: Number(redirect.port) }, () => {
          if (attempt !== target) server.close();
          resolve();
        });
      });
    } catch (cause) {
      failAttempt(target, cause.code === "EADDRINUSE" ? "port_in_use" : "listen_failed");
      return status();
    }
    if (attempt !== target) return status();

    const query = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: [
        ...new Set([
          ...TWITCH_SCOPES,
          ...(target.elevated ? ELEVATED_SCOPES : []),
          ...(target.moderation ? MODERATION_SCOPES : []),
        ]),
      ].join(" "),
      state: target.state,
      code_challenge: createHash("sha256").update(target.verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    if (session || upgradeSession) query.set("force_verify", "true");
    try {
      await openExternal(OAUTH + "authorize?" + query);
    } catch {
      failAttempt(target, "browser_failed");
    }
    return status();
  }

  const login = () => beginLogin();

  // Turns one opt-in ("elevated" or "moderation") on or off. Turning on opens Twitch's consent page only when
  // the current token lacks the scopes; turning off never contacts Twitch.
  async function setOptIn(name, enabled) {
    if (disposed) return status();
    if (enabled !== true) {
      if (attempt?.upgrade === name) failAttempt(attempt);
      if (session?.[name]) {
        session[name] = false;
        saveSession(session);
        emit();
      }
      return status();
    }
    if (!session?.verified) {
      error = "not_signed_in";
      emit();
      return status();
    }
    // A login in flight decides the session's scopes; a flag flipped meanwhile would not match its token.
    if (attempt) return status();
    if (session[`${name}Granted`]) {
      session[name] = true;
      error = undefined;
      saveSession(session);
      emit();
      return status();
    }
    return beginLogin(session, name);
  }

  const setElevated = (enabled) => setOptIn("elevated", enabled);
  const setModeration = (enabled) => setOptIn("moderation", enabled);

  function cancel() {
    if (attempt) failAttempt(attempt);
    return status();
  }

  async function logout() {
    if (attempt) finishAttempt(attempt);
    const token = clearSession();
    emit();
    await revoke(token);
    return status();
  }

  function dispose() {
    disposed = true;
    if (attempt) finishAttempt(attempt);
    clearInterval(validationTimer);
    clearTimeout(retryTimer);
  }

  return { start, login, setElevated, setModeration, cancel, logout, status, credentials, refresh, dispose };
}
