import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@carbon/react";
import { Virtuoso } from "react-virtuoso";
import { readKickMutedUsers, setKickUserMuted, subscribeKickMutes } from "../../../../utils/kickMutes";

const UNMUTE_ERROR = "Couldn't unmute this user. Try again.";

const byName = (a, b) =>
  a.username.localeCompare(b.username, undefined, { sensitivity: "base" }) || String(a.id).localeCompare(String(b.id));

const readMutedUsers = () =>
  readKickMutedUsers().data
    .filter((user) => user && user.id !== undefined && user.id !== null)
    .map((user) => ({ id: user.id, username: typeof user.username === "string" ? user.username : String(user.id) }))
    .sort(byName);

const setMembership = (setter, id, member) =>
  setter((current) => {
    const next = new Set(current);
    if (member) next.add(id);
    else next.delete(id);
    return next;
  });

// Twitch mutes are in memory in the chat window, which also hides the messages; main relays the list. Replies can
// arrive out of order, so a list older than the one shown never replaces it.
const useTwitchMuted = () => {
  const [snapshot, setSnapshot] = useState(null);
  const [unavailable, setUnavailable] = useState(false);
  const revision = useRef(-1);

  useEffect(() => {
    const twitch = window.app.twitch;
    let active = true;
    const apply = (next) => {
      if (!active || next.revision < revision.current) return;
      revision.current = next.revision;
      setSnapshot(next);
      setUnavailable(false);
    };
    const unsubscribe = twitch.onMutedChanged(apply);
    twitch.muted().then(apply, () => {
      if (active && revision.current < 0) setUnavailable(true);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  return [snapshot, setSnapshot, unavailable];
};

const describeTwitchList = (snapshot, unavailable) => {
  if (unavailable) return "Twitch muted users are unavailable.";
  if (!snapshot) return "Loading muted Twitch users…";
  return snapshot.accountId ? "No muted users." : "Sign in to Twitch to manage muted users.";
};

const mutedUserKey = (_, user) => user.id;
const ROW_SPACING = { paddingBottom: "var(--space-02)" };

const MutedRow = memo(function MutedRow({
  id,
  username,
  pending,
  failed,
  isLast,
  autoFocus,
  onUnmute,
  onAutoFocus,
}) {
  const buttonRef = useRef(null);
  const restoreFocus = useRef(false);
  const wasPending = useRef(pending);

  useEffect(() => {
    if (!autoFocus) return;
    buttonRef.current?.focus();
    onAutoFocus();
  }, [autoFocus, onAutoFocus]);

  useEffect(() => {
    if (wasPending.current && !pending) {
      const active = document.activeElement;
      if (restoreFocus.current && failed && (active === null || active === document.body)) {
        buttonRef.current?.focus();
      }
      restoreFocus.current = false;
    }
    wasPending.current = pending;
  }, [pending, failed]);

  return (
    <div
      className="settingsItem"
      role="listitem"
      style={isLast ? undefined : ROW_SPACING}>
      <div className="settingSwitchItem">
        <div className="settingsItemTitleWithInfo">
          <span className="settingsItemTitle">{username}</span>
        </div>

        <Button
          ref={buttonRef}
          kind="secondary"
          size="sm"
          aria-label={`Unmute ${username}`}
          disabled={pending}
          onClick={(event) => {
            restoreFocus.current = document.activeElement === event.currentTarget;
            onUnmute(id);
          }}>
          Unmute
        </Button>

        {failed && (
          <p className="settingsItemError" role="alert">
            {UNMUTE_ERROR}
          </p>
        )}
      </div>
    </div>
  );
});

const MutedList = ({ label, users, emptyText, pendingIds, failedIds, onUnmute }) => {
  const containerRef = useRef(null);
  const [scrollParent, setScrollParent] = useState(undefined);
  const [focusId, setFocusId] = useState(null);
  const pendingFocus = useRef(null);
  const previousPending = useRef(pendingIds);
  const usersRef = useRef(users);
  usersRef.current = users;

  useLayoutEffect(() => {
    setScrollParent(containerRef.current?.closest(".settingsContent") ?? null);
  }, []);

  const handleUnmute = useCallback(
    (id) => {
      const index = usersRef.current.findIndex((user) => user.id === id);
      if (index !== -1) pendingFocus.current = { id, index, users: usersRef.current };
      onUnmute(id);
    },
    [onUnmute],
  );

  const handleAutoFocus = useCallback(() => setFocusId(null), []);

  useEffect(() => {
    const wasPending = previousPending.current;
    previousPending.current = pendingIds;
    const attempt = pendingFocus.current;
    if (!attempt) return;

    if (!users.some((user) => user.id === attempt.id)) {
      pendingFocus.current = null;
      // The unmuted row's own button is disabled or already gone. Anything else focused means the user moved on.
      const active = document.activeElement;
      if (active && active !== document.body && !active.disabled) return;
      const remaining = new Set(users.map((user) => user.id));
      const previousIds = attempt.users.map((user) => user.id);
      let nextId = null;
      for (let i = attempt.index + 1; i < previousIds.length && nextId === null; i++) {
        if (remaining.has(previousIds[i])) nextId = previousIds[i];
      }
      if (nextId === null) {
        for (let i = attempt.index - 1; i >= 0 && nextId === null; i--) {
          if (remaining.has(previousIds[i])) nextId = previousIds[i];
        }
      }
      setFocusId(nextId);
      if (nextId === null) containerRef.current?.focus();
      return;
    }

    if (wasPending.has(attempt.id) && !pendingIds.has(attempt.id)) pendingFocus.current = null;
  }, [users, pendingIds]);

  const rowProps = useCallback(
    (user, index) => ({
      id: user.id,
      username: user.username,
      pending: pendingIds.has(user.id),
      failed: failedIds.has(user.id),
      isLast: index === users.length - 1,
      autoFocus: focusId === user.id,
      onUnmute: handleUnmute,
      onAutoFocus: handleAutoFocus,
    }),
    [pendingIds, failedIds, users.length, focusId, handleUnmute, handleAutoFocus],
  );

  const renderRow = useCallback((index, user) => <MutedRow {...rowProps(user, index)} />, [rowProps]);

  return users.length > 0 ? (
    <div ref={containerRef} className="settingsItems" role="list" aria-label={label} style={{ gap: 0 }}>
      {scrollParent === undefined ? null : (
        <Virtuoso
          {...(scrollParent ? { customScrollParent: scrollParent } : { useWindowScroll: true })}
          data={users}
          computeItemKey={mutedUserKey}
          itemContent={renderRow}
          increaseViewportBy={300}
        />
      )}
    </div>
  ) : (
    <div ref={containerRef} className="settingsItems" tabIndex={-1}>
      <div className="settingsItem">
        <div className="settingInputItem">
          <div className="highlightPhrases">
            <p>{emptyText}</p>
          </div>
        </div>
      </div>
    </div>
  );
};

const MutedPlatform = ({ id, title, note, children }) => (
  <section className="settingsAccount" aria-labelledby={id}>
    <div className="settingsAccountRow">
      <div>
        <h5 id={id}>{title}</h5>
        <p>{note}</p>
      </div>
    </div>
    {children}
  </section>
);

const MutedUsersSection = () => {
  const [mutedUsers, setMutedUsers] = useState(readMutedUsers);
  const [pendingIds, setPendingIds] = useState(() => new Set());
  const [failedIds, setFailedIds] = useState(() => new Set());
  const [twitchMuted, setTwitchMuted, twitchUnavailable] = useTwitchMuted();
  const [twitchPendingIds, setTwitchPendingIds] = useState(() => new Set());
  const [twitchFailedIds, setTwitchFailedIds] = useState(() => new Set());

  useEffect(() => subscribeKickMutes(() => setMutedUsers(readMutedUsers())), []);

  const unmute = useCallback(async (id) => {
    setMembership(setPendingIds, id, true);
    setMembership(setFailedIds, id, false);

    const succeeded = await setKickUserMuted({ id }, false);
    setMembership(setFailedIds, id, !succeeded);
    setMembership(setPendingIds, id, false);
  }, []);

  // Main answers once the chat window has dropped the mute, so success means messages show again. The list push
  // normally removes the row first; removing it here too keeps the answer from depending on which arrives first.
  const unmuteTwitch = useCallback(
    async (accountId, id) => {
      setMembership(setTwitchPendingIds, id, true);
      setMembership(setTwitchFailedIds, id, false);

      let succeeded = false;
      try {
        succeeded = (await window.app.twitch.unmute(accountId, id))?.ok === true;
      } catch {
        succeeded = false;
      }

      if (succeeded) {
        setTwitchMuted((current) =>
          current?.accountId === accountId ? { ...current, users: current.users.filter((user) => user.id !== id) } : current,
        );
      }
      setMembership(setTwitchFailedIds, id, !succeeded);
      setMembership(setTwitchPendingIds, id, false);
    },
    [setTwitchMuted],
  );

  const twitchUsers = useMemo(() => (twitchMuted ? [...twitchMuted.users].sort(byName) : []), [twitchMuted]);
  const twitchAccountId = twitchMuted?.accountId;
  const unmuteTwitchUser = useCallback((id) => unmuteTwitch(twitchAccountId, id), [twitchAccountId, unmuteTwitch]);

  return (
    <div className="settingsContentSection">
      <div className="settingsSectionHeader">
        <h4>Muted Users</h4>
        <p>Mute someone from a message or their user card. Kick and Twitch mutes are separate.</p>
      </div>

      <div className="settingsItems">
        <MutedPlatform id="settings-muted-kick" title="Kick" note="Kick account mutes.">
          <MutedList
            label="Muted Kick users"
            users={mutedUsers}
            emptyText="No muted users."
            pendingIds={pendingIds}
            failedIds={failedIds}
            onUnmute={unmute}
          />
        </MutedPlatform>

        <MutedPlatform
          id="settings-muted-twitch"
          title="Twitch"
          note="Saved in KickTalk for the signed-in Twitch account. These mutes do not affect Twitch.">
          <MutedList
            label="Muted Twitch users"
            users={twitchUsers}
            emptyText={describeTwitchList(twitchMuted, twitchUnavailable)}
            pendingIds={twitchPendingIds}
            failedIds={twitchFailedIds}
            onUnmute={unmuteTwitchUser}
          />
        </MutedPlatform>
      </div>
    </div>
  );
};

export { MutedUsersSection };
