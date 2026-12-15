import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@carbon/react";

const STORAGE_KEY = "silencedUsers";
const UNMUTE_ERROR = "Couldn't unmute this user. Try again.";

// Mirrors the shape User.jsx and the login fetch store: { data: [{ id, username }] }. Anything else reads as empty.
const parseStored = () => {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY));
    return Array.isArray(parsed?.data) ? parsed : null;
  } catch {
    return null;
  }
};

const byName = (a, b) =>
  a.username.localeCompare(b.username, undefined, { sensitivity: "base" }) || String(a.id).localeCompare(String(b.id));

const readMutedUsers = () =>
  (parseStored()?.data ?? [])
    .filter((user) => user && user.id !== undefined && user.id !== null)
    .map((user) => ({ id: user.id, username: typeof user.username === "string" ? user.username : String(user.id) }))
    .sort(byName);

// Re-reads storage so a mute made in the user dialog while the request was in flight is not overwritten.
const removeStoredMute = (id) => {
  const stored = parseStored();
  if (!stored) return;
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...stored, data: stored.data.filter((user) => user?.id !== id) }));
};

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

const MutedList = ({ label, users, emptyText, pendingIds, failedIds, onUnmute }) =>
  users.length > 0 ? (
    <div className="settingsItems" role="list" aria-label={label}>
      {users.map(({ id, username }) => (
        <div className="settingsItem" role="listitem" key={id}>
          <div className="settingSwitchItem">
            <div className="settingsItemTitleWithInfo">
              <span className="settingsItemTitle">{username}</span>
            </div>

            <Button
              kind="secondary"
              size="sm"
              aria-label={`Unmute ${username}`}
              disabled={pendingIds.has(id)}
              onClick={() => onUnmute(id)}>
              Unmute
            </Button>

            {failedIds.has(id) && (
              <p className="settingsItemError" role="alert">
                {UNMUTE_ERROR}
              </p>
            )}
          </div>
        </div>
      ))}
    </div>
  ) : (
    <div className="settingsItems">
      <div className="settingsItem">
        <div className="settingInputItem">
          <div className="highlightPhrases">
            <p>{emptyText}</p>
          </div>
        </div>
      </div>
    </div>
  );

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

  // Mutes made from a user card live in another window and arrive as a storage event.
  useEffect(() => {
    const handleStorage = (event) => {
      if (event.key === null || event.key === STORAGE_KEY) setMutedUsers(readMutedUsers());
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  const unmute = useCallback(async (id) => {
    setMembership(setPendingIds, id, true);
    setMembership(setFailedIds, id, false);

    let succeeded = false;
    try {
      const response = await window.app.kick.getUnsilenceUser(id);
      succeeded = Number.isInteger(response?.status) && response.status >= 200 && response.status < 300;
    } catch {
      succeeded = false;
    }

    if (succeeded) removeStoredMute(id);
    setMutedUsers(readMutedUsers());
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

  return (
    <div className="settingsContentSection">
      <div className="settingsSectionHeader">
        <h4>Muted Users</h4>
        <p>Messages from muted users are hidden. Mute someone from their user card. Kick and Twitch mutes are separate.</p>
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
          note="Mutes for the signed-in Twitch account, kept for this session. They clear when you sign out, switch accounts or restart KickTalk.">
          <MutedList
            label="Muted Twitch users"
            users={twitchUsers}
            emptyText={describeTwitchList(twitchMuted, twitchUnavailable)}
            pendingIds={twitchPendingIds}
            failedIds={twitchFailedIds}
            onUnmute={(id) => unmuteTwitch(twitchAccountId, id)}
          />
        </MutedPlatform>
      </div>
    </div>
  );
};

export { MutedUsersSection };
