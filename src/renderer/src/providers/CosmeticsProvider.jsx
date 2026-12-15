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

const useCosmeticsStore = create((set, get) => ({
  // Entitlements belong to the 7TV identity; each platform's sender ID is an alias.
  userStyles: new Map(),
  styleUsers: new Map(),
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
      const current = state.userStyles.get(user.id);
      if (deleting && current?.[field] !== assetId) return state;

      let styleUsers = state.styleUsers;
      const newAliases = deleting ? [] : connectionKeys(user.connections || [])
        .filter((key) => styleUsers.get(key) !== user.id);
      if (!deleting && current?.[field] === assetId && !newAliases.length) return state;
      if (!current && !newAliases.length) return state;

      const next = {
        ...current,
        [field]: deleting ? null : assetId,
        aliases: newAliases.length ? [...(current?.aliases || []), ...newAliases] : current.aliases,
      };
      const userStyles = new Map(state.userStyles);
      if (!next.badgeId && !next.paintId) {
        userStyles.delete(user.id);
        styleUsers = new Map(styleUsers);
        for (const key of next.aliases) {
          if (styleUsers.get(key) === user.id) styleUsers.delete(key);
        }
      } else {
        userStyles.set(user.id, next);
        if (newAliases.length) {
          styleUsers = new Map(styleUsers);
          for (const key of newAliases) styleUsers.set(key, user.id);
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
    const userStyle = userStyles.get(styleUsers.get(key));
    if (!userStyle) return null;
    const badge = badgeMap.get(userStyle.badgeId);
    const paint = paintMap.get(userStyle.paintId);
    return badge || paint ? { badge, paint } : null;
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
