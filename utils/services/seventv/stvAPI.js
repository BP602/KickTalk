import axios from "axios";

const getPersonalEmoteSet = async (userId) => {
  const response = await axios.get(`https://7tv.io/v3/users/${userId}/emote-sets/personal`);
  return response.data;
};

// `platform` names the native account the 7TV channel set is linked to: "kick" or "twitch".
const getChannelEmotesResult = async (channelId, platform = "kick") => {
  if (!LINK_PLATFORMS[platform]) throw new Error("Unsupported 7TV channel platform");
  console.log("[7tv Emotes] Fetching channel emotes for", platform, channelId);
  let formattedGlobalEmotes;
  let phase = "global";

  // Try to fetch channel emotes
  try {
    const globalResponse = await axios.get(`https://7tv.io/v3/emote-sets/global`);

    if (globalResponse.status !== 200) {
      const error = new Error(`[7TV Emotes] Error while fetching Global Emotes. Status: ${globalResponse.status}`);
      error.response = { status: globalResponse.status };
      throw error;
    }

    const emoteGlobalData = globalResponse?.data;

    if (emoteGlobalData) {
      formattedGlobalEmotes = [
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
      ];
    }

    // [7TV] Fetch channel emotes
    phase = "channel";
    const channelResponse = await axios.get(`https://7tv.io/v3/users/${platform}/${encodeURIComponent(channelId)}`);
    // Only a rejected channel 404 means no linked account; resolved non-200s are failures.
    if (channelResponse?.status !== 200) {
      return { emotes: formattedGlobalEmotes, failure: { status: channelResponse?.status } };
    }
    if (!channelResponse?.data?.emote_set?.emotes) return { emotes: formattedGlobalEmotes };

    const emoteSetData = channelResponse.data?.emote_set;
    const emotes = emoteSetData?.emotes;
    if (!emotes) return { emotes: formattedGlobalEmotes };

    const emoteChannelData = emotes?.map((emote) => {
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
  } catch (error) {
    console.error("[7TV Emotes] Error fetching channel emotes:", error.message);
    const emotes = formattedGlobalEmotes || [];
    if (phase === "channel" && error.response?.status === 404) return { emotes };
    return { emotes, failure: { error } };
  }
};

const getChannelEmotes = async (channelId, platform) => (await getChannelEmotesResult(channelId, platform)).emotes;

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

const sendUserPresence = async (stvId, userId) => {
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
      {
        headers: {
          "Content-Type": "application/json",
        },
      },
    );
    if (response.status !== 200) {
      throw new Error(`[7TV Presence] Error while sending user presence: ${response.status}`);
    }

    return response.data;
  } catch (error) {
    console.error("[7TV Presence] Error while sending user presence:", error.message);
  }
};

const getUserStvProfile = async (platformId) => {
  try {
    const getUserByConnectionQuery = `
    query GetUserProfile($platformId: String!) {
      users {
        userByConnection(platform: KICK, platformId: $platformId) {
          id
          emoteSets {
            id
            name
            capacity
            description
            ownerId
            kind
            emotes {
              items {
                id
                alias
                addedAt
                addedById
                originSetId
                flags {
                  zeroWidth
                }
                emote {
                  id
                  ownerId
                  defaultName
                  tags
                  aspectRatio
                  deleted
                  updatedAt
                  owner {
                    id
                    stripeCustomerId
                    updatedAt
                    searchUpdatedAt
                    highestRoleRank
                    roleIds
                  }
                  images {
                    url
                    mime
                    size
                    scale
                    width
                    height
                  }
                }
              }
            }
          }
        }
      }
    }
  `;
    // End of Selection
    const response = await axios.post(
      "https://7tv.io/v4/gql",
      {
        query: getUserByConnectionQuery,
        variables: { platformId: `${platformId}` },
      },
      {
        headers: {
          "Content-Type": "application/json",
        },
      },
    );

    if (response.status !== 200) {
      throw new Error(`[7TV Emotes] Error while fetching user STV ID: ${response.status}`);
    }

    const data = response?.data?.data?.users?.userByConnection;
    if (!data?.id) return null;
    if (!data?.emoteSets) {
      return {
        user_id: data?.id,
        emoteSets: [],
      };
    }

    const transformedEmoteSets = data?.emoteSets?.map((set) => {
      return {
        setInfo: {
          id: set.id,
          name: set.name,
          emote_count: set.emotes?.items?.length,
          capacity: set.capacity,
        },
        emotes: set?.emotes?.items?.map((emote) => {
          const image = emote.emote.images?.[0];
          return {
            id: emote.id,
            actor_id: emote.addedById,
            // v3 numeric flags, which the message parser reads: 1 is zero-width.
            flags: emote.flags?.zeroWidth ? 1 : 0,
            name: emote.alias,
            alias: emote.emote.defaultName !== emote.alias ? emote.emote.defaultName : null,
            owner: emote.emote.owner,
            file: {
              name: image?.mime.split("/")[1],
              static_name: image?.mime.split("/")[1].replace(".webp", "_static.webp"),
              width: image?.width,
              height: image?.height,
              frame_count: image?.frameCount,
              size: image?.size,
              url: image?.url,
            },
            added_timestamp: new Date(emote.addedAt).getTime(),
            platform: "7tv",
            type: set.kind.toLowerCase(),
          };
        }),
        type: set.kind.toLowerCase(),
      };
    });

    return {
      user_id: data?.id,
      emoteSets: transformedEmoteSets,
    };
  } catch (error) {
    console.error("[7TV Emotes] Error while fetching user STV ID:", error.message);
  }
};

export { getChannelEmotes, getChannelEmotesResult, getLinkedConnections, sendUserPresence, getUserStvProfile };
