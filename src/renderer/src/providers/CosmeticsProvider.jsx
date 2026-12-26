import { create } from "zustand";

// Telemetry helpers
const getRendererTracer = () =>
  (typeof window !== 'undefined' && (window.__KT_TRACER__ || window.__KT_TRACE_API__?.trace?.getTracer?.('kicktalk-renderer'))) || null;

const startSpan = (name, attributes = {}) => {
  try {
    const tracer = getRendererTracer();
    if (!tracer || typeof tracer.startSpan !== 'function') return null;
    const span = tracer.startSpan(name);
    if (span && typeof span.setAttributes === 'function') {
      span.setAttributes(attributes);
    }
    return span;
  } catch {
    return null;
  }
};

const INVALID_7TV_NULL_ID = "00000000000000000000000000";

const normalizeCosmeticId = (id, refId) => {
  if (!id && refId) return refId;
  if (id === INVALID_7TV_NULL_ID) return refId || "default_id";
  return id;
};

const argbToRgba = (color) => {
  if (typeof color !== "number") return null;
  if (color < 0) {
    color = color >>> 0;
  }

  const red = (color >> 24) & 0xff;
  const green = (color >> 16) & 0xff;
  const blue = (color >> 8) & 0xff;
  const alpha = color & 0xff;
  const normalizedAlpha = Number.isFinite(alpha) ? Math.min(Math.max(alpha / 255, 0), 1) : 1;
  const alphaString = normalizedAlpha === 1 ? "1" : normalizedAlpha.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");

  return `rgba(${red}, ${green}, ${blue}, ${alphaString || "0"})`;
};

export const buildBadgeFromData = (data = {}) => {
  const badgeId = normalizeCosmeticId(data.id, data.ref_id);
  if (!badgeId) return null;

  const host = data.host;
  let badgeUrl = data.url;

  if (!badgeUrl && host?.url && Array.isArray(host?.files) && host.files.length > 0) {
    badgeUrl = `https:${host.url}/${host.files[host.files.length - 1].name}`;
  }

  return {
    id: badgeId,
    title: data.tooltip || data.title || data.name || "",
    url: badgeUrl || null,
  };
};

export const buildPaintFromData = (data = {}) => {
  const paintId = normalizeCosmeticId(data.id, data.ref_id);
  if (!paintId) return null;

  const stops = Array.isArray(data.stops) ? data.stops : [];
  const shadows = Array.isArray(data.shadows) ? data.shadows : [];

  const rawFunction = (data.function || "linear-gradient").toLowerCase().replace(/_/g, "-");
  const gradientFunction = data.repeat ? `repeating-${rawFunction}` : rawFunction;
  const isLinear = gradientFunction === "linear-gradient" || gradientFunction === "repeating-linear-gradient";
  const firstArgument = isLinear ? `${typeof data.angle === "number" ? data.angle : 0}deg` : (data.shape || "");

  const gradientStops = stops
    .map((stop) => {
      const colorValue = typeof stop.color === "string" ? stop.color : argbToRgba(stop.color);
      if (!colorValue) return null;
      const atPercent = typeof stop.at === "number" ? Math.max(0, Math.min(100, stop.at * 100)) : 0;
      return `${colorValue} ${atPercent}%`;
    })
    .filter(Boolean)
    .join(", ");

  let backgroundImage;

  if (gradientStops) {
    const firstSegment = firstArgument ? `${firstArgument}, ` : "";
    backgroundImage = `${gradientFunction}(${firstSegment}${gradientStops})`;
  } else if (data.image_url) {
    backgroundImage = `url('${data.image_url}')`;
  } else if (data.color) {
    const fallback = typeof data.color === "string" ? data.color : argbToRgba(data.color) || "rgba(255, 255, 255, 1)";
    backgroundImage = `linear-gradient(0deg, ${fallback}, ${fallback})`;
  } else {
    backgroundImage = "linear-gradient(0deg, rgba(255, 255, 255, 1), rgba(255, 255, 255, 1))";
  }

  const dropShadows = shadows.length
    ? shadows
        .map((shadow) => {
          let rgbaColor = typeof shadow.color === "string" ? shadow.color : argbToRgba(shadow.color);
          if (!rgbaColor) return null;
          rgbaColor = rgbaColor.replace(/rgba\((\d+), (\d+), (\d+), ([0-9.]+)\)/, "rgba($1, $2, $3)");
          return `drop-shadow(${rgbaColor} ${shadow.x_offset}px ${shadow.y_offset}px ${shadow.radius}px)`;
        })
        .filter(Boolean)
        .join(" ")
    : null;

  return {
    id: paintId,
    name: data.name,
    backgroundImage,
    shadows: dropShadows,
    style: gradientFunction,
    shape: data.shape,
    url: data.image_url || null,
  };
};

const normalizePaintEntry = (paint) => {
  if (!paint) return null;

  if (paint.backgroundImage && paint.id) {
    const normalizedId = normalizeCosmeticId(paint.id, paint.ref_id);
    if (!normalizedId) return null;

    return {
      id: normalizedId,
      name: paint.name,
      backgroundImage: paint.backgroundImage,
      shadows: paint.shadows || null,
      style: paint.style,
      shape: paint.shape,
      url: paint.url || paint.image_url || null,
    };
  }

  return buildPaintFromData(paint);
};

const kickNameKey = (username) => `kick-name:${username.replaceAll("-", "_").toLowerCase()}`;

function connectionKeys(connections) {
  const keys = [];
  for (const { platform, id, username } of connections) {
    if (platform !== "KICK" && platform !== "TWITCH") continue;
    if (id) keys.push(`${platform.toLowerCase()}:${id}`);
    if (platform === "KICK" && username) keys.push(kickNameKey(username));
  }
  return keys;
}

// Internal-only userStyle indices are split into immutable shards. Updates copy the
// top-level shard array and only the buckets they touch, preserving prior snapshots.
const USER_MAP_SHARD_COUNT = 1 << 9;
const USER_MAP_SHARD_MASK = USER_MAP_SHARD_COUNT - 1;

const createUserMap = () => new Array(USER_MAP_SHARD_COUNT);

const shardIndexOf = (key) => {
  const text = typeof key === "string" ? key : String(key);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  }
  return hash & USER_MAP_SHARD_MASK;
};

const userMapGet = (map, key) => {
  if (Array.isArray(map)) return map[shardIndexOf(key)]?.get(key);
  return map.get(key);
};

// Converts legacy Map state once, then copies on write so published shards stay immutable.
const createUserMapWriter = (map) => {
  const converted = !Array.isArray(map);
  const shards = converted ? createUserMap() : map.slice();
  if (converted) {
    for (const [key, value] of map) {
      const index = shardIndexOf(key);
      let bucket = shards[index];
      if (!bucket) bucket = shards[index] = new Map();
      bucket.set(key, value);
    }
  }
  const writableBuckets = new Map();

  const bucketFor = (key, create) => {
    const index = shardIndexOf(key);
    let bucket = writableBuckets.get(index);
    if (bucket) return bucket;
    const existing = shards[index];
    if (!existing && !create) return null;
    if (existing && converted) {
      bucket = existing;
    } else if (existing) {
      bucket = new Map(existing);
      shards[index] = bucket;
    } else {
      bucket = new Map();
      shards[index] = bucket;
    }
    writableBuckets.set(index, bucket);
    return bucket;
  };

  return {
    set: (key, value) => bucketFor(key, true).set(key, value),
    delete: (key) => bucketFor(key, false)?.delete(key),
    value: () => shards,
  };
};

// Stable result per userStyle record: returned by reference until that record or
// its badge/paint assets change, so message rows keep a stable style identity.
const userStyleCache = new WeakMap();

const useCosmeticsStore = create((set, get) => ({
  // Entitlements belong to the 7TV identity; each platform's sender ID is an alias.
  userStyles: createUserMap(),
  styleUsers: createUserMap(),
  globalCosmetics: {
    badges: [],
    paints: [],
  },
  cosmeticsLookup: {
    badgeMap: new Map(),
    paintMap: new Map(),
  },

  applyEntitlement: (body, action) => {
    const { user, kind, ref_id: assetId } = body?.object || {};
    const field = kind === "BADGE" ? "badgeId" : kind === "PAINT" ? "paintId" : null;
    if (!field || !assetId || !user?.id) return;
    const deleting = action === "delete";

    set((state) => {
      const current = userMapGet(state.userStyles, user.id);
      if (deleting && current?.[field] !== assetId) return state;

      let styleUsers = state.styleUsers;
      const newAliases = deleting ? [] : connectionKeys(user.connections || [])
        .filter((key) => userMapGet(styleUsers, key) !== user.id);
      if (!deleting && current?.[field] === assetId && !newAliases.length) return state;
      if (!current && !newAliases.length) return state;

      const next = {
        ...current,
        [field]: deleting ? null : assetId,
        aliases: newAliases.length ? [...(current?.aliases || []), ...newAliases] : current.aliases,
      };
      const userStyleWriter = createUserMapWriter(state.userStyles);
      let userStyles;
      if (!next.badgeId && !next.paintId) {
        userStyleWriter.delete(user.id);
        userStyles = userStyleWriter.value();
        const removedAliases = [];
        for (const key of next.aliases) {
          if (userMapGet(styleUsers, key) === user.id) removedAliases.push(key);
        }
        if (removedAliases.length) {
          const styleUserWriter = createUserMapWriter(styleUsers);
          for (const key of removedAliases) styleUserWriter.delete(key);
          styleUsers = styleUserWriter.value();
        }
      } else {
        userStyleWriter.set(user.id, next);
        userStyles = userStyleWriter.value();
        if (newAliases.length) {
          const styleUserWriter = createUserMapWriter(styleUsers);
          for (const key of newAliases) styleUserWriter.set(key, user.id);
          styleUsers = styleUserWriter.value();
        }
      }
      return { userStyles, styleUsers };
    });
  },

  getUserStyle: (username, userId) => {
    const { getPlatformUserStyle } = get();
    return (userId ? getPlatformUserStyle(`kick:${userId}`) : null)
      ?? (username ? getPlatformUserStyle(kickNameKey(username)) : null);
  },

  getPlatformUserStyle: (key) => {
    const { userStyles, styleUsers, cosmeticsLookup: { badgeMap, paintMap } } = get();
    const userStyle = userMapGet(userStyles, userMapGet(styleUsers, key));
    if (!userStyle) return null;
    const cached = userStyleCache.get(userStyle);
    if (cached && cached.badgeMap === badgeMap && cached.paintMap === paintMap) return cached.result;
    const badge = badgeMap.get(userStyle.badgeId);
    const paint = paintMap.get(userStyle.paintId);
    const result = badge || paint ? { badge, paint } : null;
    userStyleCache.set(userStyle, { badgeMap, paintMap, result });
    return result;
  },

  addCosmetic: (body) => get().applyCosmetic(body, "create"),
  removeCosmetic: (body) => get().applyCosmetic(body, "delete"),

  applyCosmetic: (body, action) => {
    const object = body?.object;
    if (!object || object.user) return;

    const { kind, data } = object;
    const id = normalizeCosmeticId(data?.id, data?.ref_id);
    if (kind !== "BADGE" && kind !== "PAINT") {
      const span = startSpan(`seventv.unhandled_cosmetic_${action}`);
      span?.setAttributes?.({
        'cosmetic.kind': kind || 'unknown',
        'cosmetic.id': id || 'unknown',
        'cosmetic.has_user': false,
      });
      span?.end?.();
      return;
    }
    if (!id) return;

    const creating = action === "create";
    const mapName = kind === "BADGE" ? "badgeMap" : "paintMap";
    const listName = kind === "BADGE" ? "badges" : "paints";
    set((state) => {
      const current = state.cosmeticsLookup[mapName];
      if (current.has(id) === creating) return state;

      const map = new Map(current);
      const oldList = state.globalCosmetics[listName];
      let list;
      if (creating) {
        const asset = kind === "BADGE" ? buildBadgeFromData(data) : buildPaintFromData(data);
        map.set(id, asset);
        list = [...oldList, asset];
      } else {
        map.delete(id);
        list = oldList.filter((item) => item.id !== id);
      }
      return {
        globalCosmetics: { ...state.globalCosmetics, [listName]: list },
        cosmeticsLookup: { ...state.cosmeticsLookup, [mapName]: map },
      };
    });
  },

  addCosmetics: (body) => {
    set(() => {
      // Create lookup maps for O(1) access
      const badgeMap = new Map();
      const paintMap = new Map();

      if (body.badges) {
        body.badges
          .map(buildBadgeFromData)
          .filter(Boolean)
          .forEach((badge) => {
            badgeMap.set(badge.id, badge);
          });
      }

      if (body.paints) {
        body.paints
          .map(normalizePaintEntry)
          .filter(Boolean)
          .forEach((paint) => {
            paintMap.set(paint.id, paint);
          });
      }

      const badges = Array.from(badgeMap.values());
      const paints = Array.from(paintMap.values());

      return {
        globalCosmetics: {
          badges,
          paints,
        },
        cosmeticsLookup: {
          badgeMap,
          paintMap,
        },
      };
    });
  },

}));

export default useCosmeticsStore;
