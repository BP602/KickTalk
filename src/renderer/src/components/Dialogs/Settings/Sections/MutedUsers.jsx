import { useCallback, useEffect, useState } from "react";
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

const readMutedUsers = () =>
  (parseStored()?.data ?? [])
    .filter((user) => user && user.id !== undefined && user.id !== null)
    .map((user) => ({ id: user.id, username: typeof user.username === "string" ? user.username : String(user.id) }))
    .sort(
      (a, b) =>
        a.username.localeCompare(b.username, undefined, { sensitivity: "base" }) || String(a.id).localeCompare(String(b.id)),
    );

// Re-reads storage so a mute made in the user dialog while the request was in flight is not overwritten.
const removeStoredMute = (id) => {
  const stored = parseStored();
  if (!stored) return;
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...stored, data: stored.data.filter((user) => user?.id !== id) }));
};

const MutedUsersSection = () => {
  const [mutedUsers, setMutedUsers] = useState(readMutedUsers);
  const [pendingIds, setPendingIds] = useState(() => new Set());
  const [failedIds, setFailedIds] = useState(() => new Set());

  // Mutes made from a user card live in another window and arrive as a storage event.
  useEffect(() => {
    const handleStorage = (event) => {
      if (event.key === null || event.key === STORAGE_KEY) setMutedUsers(readMutedUsers());
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  const setMembership = (setter, id, member) =>
    setter((current) => {
      const next = new Set(current);
      if (member) next.add(id);
      else next.delete(id);
      return next;
    });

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

  return (
    <div className="settingsContentSection">
      <div className="settingsSectionHeader">
        <h4>Muted Users</h4>
        <p>Kick account mutes: messages from muted users are hidden. Mute someone from their user card.</p>
      </div>

      {mutedUsers.length > 0 ? (
        <div className="settingsItems" role="list" aria-label="Muted users">
          {mutedUsers.map(({ id, username }) => (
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
                  onClick={() => unmute(id)}>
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
                <p>No muted users.</p>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export { MutedUsersSection };
