import { afterEach, beforeEach, describe, expect, it } from "vitest";
import useCosmeticsStore from "../src/renderer/src/providers/CosmeticsProvider.jsx";

const initialState = useCosmeticsStore.getState();
const store = () => useCosmeticsStore.getState();

const addBadge = (id, title = id) => store().addCosmetic({
  object: { kind: "BADGE", data: { id, title, url: `https://example.test/${id}.webp` } },
});

const addPaint = (id, name = id) => store().addCosmetic({
  object: { kind: "PAINT", data: { id, name, color: "#112233" } },
});

const entitlement = (kind, refId, user) => ({ object: { kind, ref_id: refId, user } });

const seedCosmetics = ({ badges = [], paints = [] } = {}) => {
  const badgeMap = new Map();
  const paintMap = new Map();
  for (const { id } of badges) {
    badgeMap.set(id, { id, title: id, url: `https://example.test/${id}.webp` });
  }
  for (const { id } of paints) {
    paintMap.set(id, { id, name: id, backgroundImage: "linear-gradient(0deg, #112233, #112233)", shadows: null });
  }
  return {
    globalCosmetics: { badges: [...badgeMap.values()], paints: [...paintMap.values()] },
    cosmeticsLookup: { badgeMap, paintMap },
  };
};

let unsubscribes = [];

const watchPublications = () => {
  let count = 0;
  const unsub = useCosmeticsStore.subscribe(() => { count++; });
  unsubscribes.push(unsub);
  return {
    count: () => count,
    reset: () => { count = 0; },
  };
};

beforeEach(() => {
  useCosmeticsStore.setState(initialState);
  unsubscribes = [];
});

afterEach(() => {
  for (const unsub of unsubscribes) unsub();
  unsubscribes = [];
  useCosmeticsStore.setState(initialState);
});

describe("CosmeticsProvider entitlement indices", () => {
  it("resolves multi-platform aliases and publishes only on style or alias changes", () => {
    addBadge("badge-1");
    addPaint("paint-1");
    addPaint("paint-2");
    const changes = watchPublications();
    const user = {
      id: "stv-1",
      connections: [
        { platform: "TWITCH", id: "t1", username: "twitch_alice" },
        { platform: "KICK", id: "k1", username: "Kick-Alice" },
        { platform: "DISCORD", id: "d1", username: "discord_alice" },
        { platform: "KICK", id: "", username: "" },
      ],
    };

    changes.reset();
    store().applyEntitlement(entitlement("BADGE", "badge-1", user), "create");
    expect(changes.count()).toBe(1);
    expect(store().getPlatformUserStyle("twitch:t1")?.badge?.id).toBe("badge-1");
    expect(store().getPlatformUserStyle("kick:k1")?.badge?.id).toBe("badge-1");
    expect(store().getPlatformUserStyle("kick-name:kick_alice")?.badge?.id).toBe("badge-1");
    expect(store().getUserStyle("KICK-ALICE")?.badge?.id).toBe("badge-1");
    expect(store().getUserStyle(undefined, "k1")?.badge?.id).toBe("badge-1");
    expect(store().getPlatformUserStyle("discord:d1")).toBeNull();
    expect(store().getPlatformUserStyle(undefined)).toBeNull();

    changes.reset();
    store().applyEntitlement(entitlement("BADGE", "badge-1", user), "create");
    expect(changes.count()).toBe(0);

    const aliasUser = {
      ...user,
      connections: [...user.connections, { platform: "TWITCH", id: "t1-alias", username: "alias" }],
    };
    store().applyEntitlement(entitlement("PAINT", "paint-1", aliasUser), "create");
    expect(changes.count()).toBe(1);
    expect(store().getPlatformUserStyle("twitch:t1")?.paint?.id).toBe("paint-1");
    expect(store().getPlatformUserStyle("twitch:t1-alias")?.paint?.id).toBe("paint-1");

    changes.reset();
    store().applyEntitlement(entitlement("PAINT", "paint-2", aliasUser), "create");
    expect(changes.count()).toBe(1);
    expect(store().getPlatformUserStyle("kick:k1")?.paint?.id).toBe("paint-2");

    changes.reset();
    store().applyEntitlement(entitlement("BADGE", "badge-1", { id: "stv-1" }), "delete");
    expect(changes.count()).toBe(1);
    expect(store().getPlatformUserStyle("twitch:t1")?.badge).toBeUndefined();
    expect(store().getPlatformUserStyle("twitch:t1")?.paint?.id).toBe("paint-2");

    changes.reset();
    store().applyEntitlement(entitlement("BADGE", "badge-1", { id: "stv-1" }), "delete");
    expect(changes.count()).toBe(0);

    changes.reset();
    store().applyEntitlement(entitlement("PAINT", "paint-2", { id: "stv-1" }), "delete");
    expect(changes.count()).toBe(1);
    expect(store().getPlatformUserStyle("twitch:t1")).toBeNull();
    expect(store().getPlatformUserStyle("twitch:t1-alias")).toBeNull();
    expect(store().getPlatformUserStyle("kick:k1")).toBeNull();
    expect(store().getPlatformUserStyle("kick-name:kick_alice")).toBeNull();

    changes.reset();
    store().applyEntitlement(entitlement("PAINT", "paint-2", { id: "stv-1" }), "delete");
    expect(changes.count()).toBe(0);
  });

  it("preserves alias ownership across colliding accounts and corrupted reverse-index entries", () => {
    useCosmeticsStore.setState(seedCosmetics({ badges: [{ id: "badge-1" }, { id: "badge-2" }], paints: [{ id: "paint-1" }, { id: "paint-2" }] }));
    const first = { id: "stv-a", connections: [{ platform: "KICK", id: "ka", username: "Shared-Name" }] };
    const second = { id: "stv-b", connections: [{ platform: "KICK", id: "kb", username: "shared_name" }] };

    store().applyEntitlement(entitlement("BADGE", "badge-1", first), "create");
    store().applyEntitlement(entitlement("PAINT", "paint-1", first), "create");
    store().applyEntitlement(entitlement("BADGE", "badge-2", second), "create");
    store().applyEntitlement(entitlement("PAINT", "paint-2", second), "create");

    expect(store().getPlatformUserStyle("kick-name:shared_name")?.badge?.id).toBe("badge-2");
    expect(store().getPlatformUserStyle("kick:ka")?.paint?.id).toBe("paint-1");
    expect(store().getPlatformUserStyle("kick:kb")?.paint?.id).toBe("paint-2");

    store().applyEntitlement(entitlement("BADGE", "badge-1", { id: "stv-a" }), "delete");
    store().applyEntitlement(entitlement("PAINT", "paint-1", { id: "stv-a" }), "delete");
    expect(store().getPlatformUserStyle("kick:ka")).toBeNull();
    expect(store().getPlatformUserStyle("kick-name:shared_name")?.paint?.id).toBe("paint-2");

    store().applyEntitlement(entitlement("BADGE", "badge-2", { id: "stv-b" }), "delete");
    store().applyEntitlement(entitlement("PAINT", "paint-2", { id: "stv-b" }), "delete");
    expect(store().getPlatformUserStyle("kick-name:shared_name")).toBeNull();

    const legacyUserStyles = new Map([[
      "stv-c",
      {
        badgeId: "badge-1",
        paintId: null,
        aliases: ["kick:k-stale", "kick:unmapped", "twitch:tc"],
      },
    ]]);
    const legacyStyleUsers = new Map([
      ["kick:k-stale", "ghost"],
      ["kick-name:ghost", "ghost"],
      ["twitch:tc", "stv-c"],
    ]);
    useCosmeticsStore.setState({
      userStyles: legacyUserStyles,
      styleUsers: legacyStyleUsers,
      ...seedCosmetics({ badges: [{ id: "badge-1" }] }),
    });
    const legacyEntry = legacyUserStyles.get("stv-c");

    expect(store().getPlatformUserStyle("twitch:tc")?.badge?.id).toBe("badge-1");
    store().applyEntitlement(entitlement("BADGE", "badge-1", { id: "stv-c" }), "delete");

    expect(store().getPlatformUserStyle("twitch:tc")).toBeNull();
    expect(legacyUserStyles.size).toBe(1);
    expect(legacyUserStyles.get("stv-c")).toBe(legacyEntry);
    expect(legacyEntry.badgeId).toBe("badge-1");
    expect(legacyStyleUsers.get("kick:k-stale")).toBe("ghost");
    expect(legacyStyleUsers.get("twitch:tc")).toBe("stv-c");
    expect(legacyStyleUsers.size).toBe(3);

    const changes = watchPublications();
    changes.reset();
    store().applyEntitlement(entitlement("BADGE", "badge-1", {
      id: "ghost",
      connections: [{ platform: "KICK", id: "k-stale", username: "ghost" }],
    }), "create");
    expect(changes.count()).toBe(0);
  });

  it("returns a stable style object until the style or its assets change", () => {
    addBadge("badge-1");
    addPaint("paint-1");
    addPaint("paint-2");
    const user = { id: "stv-stable", connections: [{ platform: "KICK", id: "k-stable", username: "stable_user" }] };
    store().applyEntitlement(entitlement("BADGE", "badge-1", user), "create");
    store().applyEntitlement(entitlement("PAINT", "paint-1", user), "create");

    const first = store().getPlatformUserStyle("kick:k-stable");
    expect(store().getPlatformUserStyle("kick:k-stable")).toBe(first);
    expect(store().getUserStyle("stable_user")).toBe(first);

    // An unrelated entitlement must not invalidate the cached result.
    store().applyEntitlement(entitlement("BADGE", "badge-1", { id: "other" }), "create");
    expect(store().getPlatformUserStyle("kick:k-stable")).toBe(first);

    // Changing the user's own paint yields a fresh result, and caches again.
    store().applyEntitlement(entitlement("PAINT", "paint-2", user), "create");
    const changed = store().getPlatformUserStyle("kick:k-stable");
    expect(changed).not.toBe(first);
    expect(changed?.paint?.id).toBe("paint-2");
    expect(store().getPlatformUserStyle("kick:k-stable")).toBe(changed);

    // Removing the last asset resolves to null, not a stale cached result.
    store().applyEntitlement(entitlement("PAINT", "paint-2", { id: "stv-stable" }), "delete");
    store().applyEntitlement(entitlement("BADGE", "badge-1", { id: "stv-stable" }), "delete");
    expect(store().getPlatformUserStyle("kick:k-stable")).toBeNull();
  });

  it("keeps published snapshots immutable when a style changes without new aliases", () => {
    addBadge("badge-1");
    addPaint("paint-1");
    addPaint("paint-2");
    const user = {
      id: "stv-1",
      connections: [{ platform: "KICK", id: "k1", username: "snap_user" }],
    };
    store().applyEntitlement(entitlement("BADGE", "badge-1", user), "create");
    store().applyEntitlement(entitlement("PAINT", "paint-1", user), "create");

    const snapshot = store();
    const snapshotUserStyles = snapshot.userStyles;
    const snapshotStyleUsers = snapshot.styleUsers;
    const changes = watchPublications();

    changes.reset();
    store().applyEntitlement(entitlement("PAINT", "paint-2", user), "create");
    expect(changes.count()).toBe(1);
    expect(store().userStyles).not.toBe(snapshotUserStyles);
    expect(store().styleUsers).toBe(snapshotStyleUsers);
    expect(store().getPlatformUserStyle("kick:k1")?.paint?.id).toBe("paint-2");

    useCosmeticsStore.setState(snapshot);
    expect(store().userStyles).toBe(snapshotUserStyles);
    expect(store().getPlatformUserStyle("kick:k1")?.paint?.id).toBe("paint-1");
  });

  it("updates and deletes colliding shard buckets without disturbing neighboring users", () => {
    addBadge("badge-1");
    addPaint("paint-1");
    addPaint("paint-2");
    const users = Array.from({ length: 300 }, (_, i) => ({
      id: `stv-${i}`,
      connections: [
        { platform: "TWITCH", id: `t${i}`, username: `tw_${i}` },
        { platform: "KICK", id: `k${i}`, username: `kick-${i}` },
      ],
    }));

    for (const user of users) {
      store().applyEntitlement(entitlement("BADGE", "badge-1", user), "create");
    }
    for (let i = 0; i < users.length; i += 2) {
      store().applyEntitlement(entitlement("PAINT", "paint-1", users[i]), "create");
    }
    for (let i = 0; i < users.length; i += 3) {
      store().applyEntitlement(entitlement("BADGE", "badge-1", { id: users[i].id }), "delete");
      store().applyEntitlement(entitlement("PAINT", "paint-1", { id: users[i].id }), "delete");
    }

    for (let i = 0; i < users.length; i++) {
      const twitchStyle = store().getPlatformUserStyle(`twitch:t${i}`);
      const kickStyle = store().getPlatformUserStyle(`kick:k${i}`);
      const nameStyle = store().getPlatformUserStyle(`kick-name:kick_${i}`);
      if (i % 3 === 0) {
        expect(twitchStyle).toBeNull();
        expect(kickStyle).toBeNull();
        expect(nameStyle).toBeNull();
      } else {
        expect(twitchStyle?.badge?.id).toBe("badge-1");
        expect(kickStyle?.badge?.id).toBe("badge-1");
        expect(nameStyle?.badge?.id).toBe("badge-1");
        expect(twitchStyle?.paint?.id).toBe(i % 2 === 0 ? "paint-1" : undefined);
      }
    }
  });

  it("keeps another user's alias when deleting a corrupted entry that lists it", () => {
    useCosmeticsStore.setState(seedCosmetics({ badges: [{ id: "badge-1" }], paints: [{ id: "paint-1" }] }));
    useCosmeticsStore.setState({
      userStyles: new Map([
        ["stv-corrupt", { badgeId: "badge-1", paintId: null, aliases: ["kick:other", "kick:missing"] }],
        ["stv-other-user", { badgeId: null, paintId: "paint-1", aliases: ["kick:other"] }],
      ]),
      styleUsers: new Map([["kick:other", "stv-other-user"]]),
    });
    const changes = watchPublications();

    changes.reset();
    store().applyEntitlement(entitlement("BADGE", "badge-1", { id: "stv-corrupt" }), "delete");
    expect(changes.count()).toBe(1);
    expect(store().getPlatformUserStyle("kick:other")?.paint?.id).toBe("paint-1");
  });
});
