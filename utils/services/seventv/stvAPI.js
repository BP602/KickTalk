import axios from "axios";

const getPersonalEmoteSet = async (userId) => {
  const response = await axios.get(`https://7tv.io/v3/users/${userId}/emote-sets/personal`);
  return response.data;
};

const freezeShared = (value) => {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) freezeShared(item);
  } else {
    for (const key of Object.keys(value)) freezeShared(value[key]);
  }
  return Object.freeze(value);
};

const fetchFormattedGlobalEmotes = async (loadEmotes) => {
  const globalResponse = await loadEmotes("https://7tv.io/v3/emote-sets/global");

  if (globalResponse.status !== 200) {
    const error = new Error(`[7TV Emotes] Error while fetching Global Emotes. Status: ${globalResponse.status}`);
    error.response = { status: globalResponse.status };
    throw error;
  }

  const emoteGlobalData = globalResponse?.data;
  if (!emoteGlobalData) return undefined;

  return freezeShared([
    {
      setInfo: {
        id: emoteGlobalData.id,
        name: emoteGlobalData.name,
        emote_count: emoteGlobalData.emote_count,
        capacity: emoteGlobalData.capacity,
      },
      emotes: emoteGlobalData.emotes.map((emote) => {
        return {
          id: emote.id,
          actor_id: emote.actor_id,
          flags: emote.flags,
          name: emote.name,
          alias: emote.data.name !== emote.name ? emote.data.name : null,
          owner: emote.data.owner,
          file: emote.data.host.files?.[0] || emote.data.host.files?.[1],
          added_timestamp: emote.timestamp,
          platform: "7tv",
          type: "global",
        };
      }),
      type: "global",
    },
  ]);
};

// One initialization scope shares a single global read and format pass. Every channel result
// references the same frozen global set and emote objects. Rejected reads are released so the
// next caller retries instead of inheriting the failure.
const createGlobalEmoteLoader = (loadEmotes = axios.get) => {
  let shared;
  return () => {
    if (!shared) {
      shared = fetchFormattedGlobalEmotes(loadEmotes).catch((error) => {
        shared = undefined;
        throw error;
      });
    }
    return shared;
  };
};

// `platform` names the native account the 7TV channel set is linked to: "kick" or "twitch".
const getChannelEmotesResult = async (channelId, platform = "kick", { loadEmotes = axios.get, loadGlobalEmotes } = {}) => {
  if (!Object.hasOwn(LINK_PLATFORMS, platform)) throw new Error("Unsupported 7TV channel platform");
  if (!(typeof channelId === "string" || typeof channelId === "number") || !/^\d+$/.test(channelId)) {
    throw new Error("Invalid 7TV channel ID");
  }
  console.log("[7tv Emotes] Fetching channel emotes for", platform, channelId);
  let formattedGlobalEmotes;

  // Both reads are independent; start them together and keep the global read's failure
  // authoritative so callers see the same fallback values as a serial global-then-channel load.
  const globalLoad = (async () => loadGlobalEmotes ? loadGlobalEmotes() : fetchFormattedGlobalEmotes(loadEmotes))();
  const channelLoad = (async () => loadEmotes(`https://7tv.io/v3/users/${platform}/${channelId}`))();
  // Attach a handler immediately so an early global failure never leaves the channel rejection unhandled.
  channelLoad.catch(() => {});

  try {
    formattedGlobalEmotes = await globalLoad;
  } catch (error) {
    console.error("[7TV Emotes] Error fetching channel emotes:", error.message);
    return { emotes: [], failure: { error } };
  }

  let channelResponse;
  try {
    channelResponse = await channelLoad;
  } catch (error) {
    console.error("[7TV Emotes] Error fetching channel emotes:", error.message);
    if (error.response?.status === 404) return { emotes: formattedGlobalEmotes };
    return { emotes: formattedGlobalEmotes, failure: { error } };
  }

  // Only a rejected channel 404 means no linked account; resolved non-200s are failures.
  if (channelResponse?.status !== 200) {
    return { emotes: formattedGlobalEmotes, failure: { status: channelResponse?.status } };
  }
  if (!channelResponse?.data?.emote_set?.emotes) return { emotes: formattedGlobalEmotes };

  const emoteSetData = channelResponse.data?.emote_set;
  const emotes = emoteSetData?.emotes;
  if (!emotes) return { emotes: formattedGlobalEmotes };

  let emoteChannelData;
  try {
    emoteChannelData = emotes?.map((emote) => {
      return {
        id: emote.id,
        actor_id: emote.actor_id,
        flags: emote.flags,
        name: emote.name,
        alias: emote.data.name !== emote.name ? emote.data.name : null,
        owner: emote.data.owner,
        file: emote.data.host.files?.[0] || emote.data.host.files?.[1],
        added_timestamp: emote.timestamp,
        platform: "7tv",
        type: "channel",
      };
    });
  } catch (error) {
    // A malformed channel emote must not lose the global emotes.
    console.error("[7TV Emotes] Error formatting channel emotes:", error.message);
    return { emotes: formattedGlobalEmotes, failure: { error } };
  }

  console.log("[7tv Emotes] Successfully fetched channel and global emotes");

  const channelFormattedSets = [
    ...formattedGlobalEmotes,
    {
      setInfo: {
        id: emoteSetData.id,
        name: emoteSetData.name,
        owner: emoteSetData.owner,
        emote_count: emoteSetData?.emote_count,
        capacity: emoteSetData?.capacity,
      },
      user: channelResponse?.data?.user,
      emotes: emoteChannelData,
      type: "channel",
    },
  ];

  console.log("[7TV Emotes] Channel Formatted Sets:", channelFormattedSets);

  return { emotes: channelFormattedSets };
};

const getChannelEmotes = async (channelId, platform, options) => (await getChannelEmotesResult(channelId, platform, options)).emotes;

const LINK_PLATFORMS = { kick: "KICK", twitch: "TWITCH" };

// Discovery is speculative and blocks the Add dialog's prefill, so an unavailable 7TV must fail fast.
const LINK_LOOKUP_TIMEOUT_MS = 4000;

// 7TV v3 `user.connections` for the account linked to a native platform ID. Returns the 7TV
// user's connections as [{ platform:'kick'|'twitch', id, username }], or [] when 7TV has no
// account for that ID. Throws on any other failure. The queried ID must appear among the
// returned connections, otherwise the response is not for the requested account. An optional
// `signal` cancels the request; the request is bounded by LINK_LOOKUP_TIMEOUT_MS either way.
const getLinkedConnections = async (platform, platformId, { signal } = {}) => {
  const wanted = LINK_PLATFORMS[platform];
  const id = String(platformId ?? "");
  if (!wanted || !id) throw new Error("Unsupported 7TV connection lookup");
  let response;
  try {
    response = await axios.get(`https://7tv.io/v3/users/${platform}/${encodeURIComponent(id)}`, {
      timeout: LINK_LOOKUP_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (error?.response?.status === 404) return [];
    throw error;
  }
  if (response?.status === 404) return [];
  if (response?.status !== 200) throw new Error(`7TV connections lookup failed: ${response?.status}`);
  const connections = response.data?.user?.connections;
  if (!Array.isArray(connections)) return [];
  const normalized = connections
    .filter((connection) => connection && connection.id != null && typeof connection.platform === "string")
    .map((connection) => ({
      platform: connection.platform.toLowerCase(),
      id: String(connection.id),
      username: typeof connection.username === "string" ? connection.username : "",
    }));
  return normalized.some((connection) => connection.platform === platform && connection.id === id)
    ? normalized
    : [];
};

const sendUserPresence = async (stvId, userId, signal) => {
  const request = {
    headers: {
      "Content-Type": "application/json",
    },
    timeout: 10 * 1000,
    validateStatus: (status) => status >= 100 && status <= 599,
    ...(signal ? { signal } : {}),
  };
  try {
    const response = await axios.post(
      `https://7tv.io/v3/users/${stvId}/presences`,
      {
        kind: 1,
        passive: true,
        session_id: undefined,
        data: {
          platform: "KICK",
          id: `${userId}`,
        },
      },
      request,
    );
    return { status: response.status, retryAfter: response.headers?.["retry-after"] };
  } catch (error) {
    if (signal?.aborted) return null;
    console.error("[7TV Presence] Error while sending user presence:", error.message);
    return null;
  }
};

const getUserStvProfile = async (platformId) => {
  try {
    const emoteSetSelection = `
      id
      name
      capacity
      emotes {
        items {
          id
          alias
          addedAt
          addedById
          flags {
            zeroWidth
          }
          emote {
            id
            defaultName
            images {
              url
              mime
              size
              scale
              width
              height
              frameCount
            }
          }
        }
      }
    `;
    const getUserByConnectionQuery = `
      query GetUserProfile($platformId: String!) {
        users {
          userByConnection(platform: KICK, platformId: $platformId) {
            id
            personalEmoteSet {
              ${emoteSetSelection}
            }
            emoteSets {
              id
              kind
            }
          }
        }
      }
    `;
    const getEmoteSetsQuery = `
      query GetEmoteSets($ids: [Id!]!) {
        emoteSets {
          emoteSets(ids: $ids) {
            ${emoteSetSelection}
          }
        }
      }
    `;

    const postGraphQL = async (query, variables) => {
      const response = await axios.post(
        "https://7tv.io/v4/gql",
        { query, variables },
        { headers: { "Content-Type": "application/json" } },
      );
      if (response.status !== 200) {
        throw new Error(`[7TV Emotes] Error while fetching user STV ID: ${response.status}`);
      }
      if (response.data?.errors?.length || !response.data?.data) {
        throw new Error("[7TV Emotes] Invalid GraphQL profile response");
      }
      return response.data.data;
    };

    // Every set fetched here is personal by construction (the primary
    // personalEmoteSet plus PERSONAL ids from the index), so type is fixed.
    const transformEmoteSet = (set) => {
      const type = "personal";
      return {
        setInfo: {
          id: set.id,
          name: set.name,
          emote_count: set.emotes?.items?.length,
          capacity: set.capacity,
        },
        emotes: (set.emotes?.items ?? []).map((emote) => {
          const image = emote.emote?.images?.[0];
          const extension = image?.mime?.split("/")[1];
          return {
            id: emote.id,
            actor_id: emote.addedById,
            // v3 numeric flags, which the message parser reads: 1 is zero-width.
            flags: emote.flags?.zeroWidth ? 1 : 0,
            name: emote.alias,
            alias: emote.emote?.defaultName !== emote.alias ? emote.emote?.defaultName : null,
            owner: null,
            file: {
              name: extension,
              static_name: extension?.replace(".webp", "_static.webp"),
              width: image?.width,
              height: image?.height,
              frame_count: image?.frameCount,
              size: image?.size,
              url: image?.url,
            },
            added_timestamp: new Date(emote.addedAt).getTime(),
            platform: "7tv",
            type,
          };
        }),
        type,
      };
    };

    const payload = await postGraphQL(getUserByConnectionQuery, { platformId: `${platformId}` });
    const data = payload?.users?.userByConnection;
    if (data === null) return null;
    if (!data?.id) throw new Error("[7TV Emotes] Incomplete profile response");

    // Users can be granted personal sets besides their own. The index names them all, in the order that decides which
    // set wins when two emotes share a name; 7TV accepts at most 50 ids per request.
    const primary = data.personalEmoteSet;
    const loaded = new Map(primary ? [[primary.id, primary]] : []);
    const ids = new Set((data.emoteSets ?? []).filter((set) => set.kind === "PERSONAL").map((set) => set.id));
    if (primary) ids.add(primary.id);
    const missing = [...ids].filter((id) => !loaded.has(id));
    for (let offset = 0; offset < missing.length; offset += 50) {
      const fetched = await postGraphQL(getEmoteSetsQuery, { ids: missing.slice(offset, offset + 50) });
      for (const set of fetched?.emoteSets?.emoteSets ?? []) loaded.set(set.id, set);
    }
    if ([...ids].some((id) => !loaded.has(id))) throw new Error("[7TV Emotes] Incomplete personal emote sets");

    return {
      user_id: data.id,
      emoteSets: [...ids].map((id) => transformEmoteSet(loaded.get(id))),
    };
  } catch (error) {
    console.error("[7TV Emotes] Error while fetching user STV ID:", error.message);
  }
};

export {
  createGlobalEmoteLoader,
  getChannelEmotes,
  getChannelEmotesResult,
  getLinkedConnections,
  sendUserPresence,
  getUserStvProfile,
};
