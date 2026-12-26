import { useMemo, useEffect } from "react";
import useChatStore from "../../../providers/ChatProvider";
import { useShallow } from "zustand/react/shallow";

const INACTIVE_SUBSCRIPTION = { active: false, expiresAt: null };
const ACTIVE_SUBSCRIPTION = { active: true, expiresAt: null };

const readSubscriptionState = (subscription, now) => {
  if (!subscription) return INACTIVE_SUBSCRIPTION;

  if (typeof subscription === "boolean") {
    return subscription ? ACTIVE_SUBSCRIPTION : INACTIVE_SUBSCRIPTION;
  }

  if (typeof subscription === "string") {
    const normalized = subscription.toLowerCase();
    return normalized === "active" || normalized === "subscribed" ? ACTIVE_SUBSCRIPTION : INACTIVE_SUBSCRIPTION;
  }

  if (typeof subscription === "number") {
    return subscription > 0 ? ACTIVE_SUBSCRIPTION : INACTIVE_SUBSCRIPTION;
  }

  if (typeof subscription === "object") {
    if (typeof subscription.is_subscribed === "boolean") {
      return subscription.is_subscribed ? ACTIVE_SUBSCRIPTION : INACTIVE_SUBSCRIPTION;
    }

    if (typeof subscription.active === "boolean") {
      return subscription.active ? ACTIVE_SUBSCRIPTION : INACTIVE_SUBSCRIPTION;
    }

    if (typeof subscription.status === "string") {
      const normalized = subscription.status.toLowerCase();
      return normalized === "active" || normalized === "subscribed" || normalized === "renewed"
        ? ACTIVE_SUBSCRIPTION
        : INACTIVE_SUBSCRIPTION;
    }

    if (typeof subscription.state === "string") {
      const normalized = subscription.state.toLowerCase();
      return normalized === "active" || normalized === "subscribed" ? ACTIVE_SUBSCRIPTION : INACTIVE_SUBSCRIPTION;
    }

    if (typeof subscription.current_state === "string") {
      const normalized = subscription.current_state.toLowerCase();
      return normalized === "active" || normalized === "subscribed" ? ACTIVE_SUBSCRIPTION : INACTIVE_SUBSCRIPTION;
    }

    // Some Kick responses provide timestamps like `ends_at` when still active.
    if (subscription.ends_at) {
      const endsAt = new Date(subscription.ends_at).getTime();
      if (!Number.isNaN(endsAt)) {
        return endsAt > now ? { active: true, expiresAt: endsAt } : INACTIVE_SUBSCRIPTION;
      }
    }

    return INACTIVE_SUBSCRIPTION;
  }

  return INACTIVE_SUBSCRIPTION;
};

// A missing global set name/id previously generated a fresh random section key on every call, which
// defeated both identity and deep-equality checks. Keep the generated suffix stable per set object.
const fallbackSectionKeys = new WeakMap();

const getFallbackSectionKey = (set) => {
  if (set !== null && (typeof set === "object" || typeof set === "function")) {
    if (fallbackSectionKeys.has(set)) return fallbackSectionKeys.get(set);
    const key = Math.random().toString(36).slice(2);
    fallbackSectionKeys.set(set, key);
    return key;
  }

  return Math.random().toString(36).slice(2);
};

// Each set's cloned section depends on the room id/slug/label/user, the subscription result and the
// emotes array. Everything else lives on the set object itself, which is the weak key.
const setSectionCache = new WeakMap();
const roomChannelSetCache = new WeakMap();

const findChannelSet = (room) => {
  if (!room || typeof room !== "object") {
    return (room?.emotes || []).find((set) => (set?.name || "").toLowerCase() === "channel_set");
  }

  const cached = roomChannelSetCache.get(room);
  if (cached && cached.emotes === room.emotes) return cached.channelSet;

  const channelSet = (room.emotes || []).find((set) => (set?.name || "").toLowerCase() === "channel_set");
  roomChannelSetCache.set(room, { emotes: room.emotes, channelSet });
  return channelSet;
};

const buildSection = (room, set, sectionKind, sectionKey, sectionLabel, allowSubscriberEmotes, emoteFilter) => {
  const emotes = Array.isArray(set.emotes) ? set.emotes : [];
  const filteredEmotes = typeof emoteFilter === "function" ? emotes.filter(emoteFilter) : emotes;

  if (filteredEmotes.length === 0) {
    return null;
  }

  const clonedSet = {
    ...set,
    emotes: filteredEmotes.map((emote) => ({
      ...emote,
      __allowUse: !emote?.subscribers_only || allowSubscriberEmotes,
      __sectionKey: sectionKey,
      __sectionLabel: sectionLabel,
      __sectionKind: sectionKind,
      __sourceChatroomId: room?.id,
    })),
    sectionKey,
    sectionKind,
    sectionLabel,
    allowSubscriberEmotes,
    sourceChatroomId: room?.id,
    sourceChatroomSlug: room?.slug,
  };

  if (sectionKind === "channel") {
    clonedSet.user = clonedSet.user || room?.streamerData?.user || null;
  }

  return clonedSet;
};

const subscribersOnlyFilter = (emote) => Boolean(emote?.subscribers_only);

// Keyed by the active room so every hook instance for that room shares one sections array.
const sharedResults = new Map();
const MAX_SHARED_RESULTS = 8;

const setSharedResult = (activeChatroomId, result) => {
  if (sharedResults.has(activeChatroomId)) {
    sharedResults.delete(activeChatroomId);
  }
  sharedResults.set(activeChatroomId, result);

  if (sharedResults.size > MAX_SHARED_RESULTS) {
    const oldestKey = sharedResults.keys().next().value;
    sharedResults.delete(oldestKey);
  }
};

const createPreviousMatcher = (sections) => {
  if (!Array.isArray(sections)) return () => null;

  const index = new Map();
  sections.forEach((section) => {
    if (!section) return;

    let byKind = index.get(section.sourceChatroomId);
    if (!byKind) {
      byKind = new Map();
      index.set(section.sourceChatroomId, byKind);
    }

    let byKey = byKind.get(section.sectionKind);
    if (!byKey) {
      byKey = new Map();
      byKind.set(section.sectionKind, byKey);
    }

    let bucket = byKey.get(section.sectionKey);
    if (!bucket) {
      bucket = { items: [], cursor: 0 };
      byKey.set(section.sectionKey, bucket);
    }
    bucket.items.push(section);
  });

  return (candidate) => {
    const byKind = index.get(candidate.sourceChatroomId);
    if (!byKind) return null;

    const byKey = byKind.get(candidate.sectionKind);
    if (!byKey) return null;

    const bucket = byKey.get(candidate.sectionKey);
    if (!bucket || bucket.cursor >= bucket.items.length) return null;

    return bucket.items[bucket.cursor++];
  };
};

export const computeAccessibleKickEmotes = (chatrooms, activeChatroomId) => {
  if (!Array.isArray(chatrooms)) return [];

  const now = Date.now();
  const shared = sharedResults.get(activeChatroomId);
  if (shared && shared.chatrooms === chatrooms && now < shared.validUntil) {
    return shared.sections;
  }

  const previousSections = shared ? shared.sections : null;
  const activeRoom = chatrooms.find((room) => room?.id === activeChatroomId);
  if (!activeRoom) {
    const sections = Array.isArray(previousSections) && previousSections.length === 0 ? previousSections : [];
    setSharedResult(activeChatroomId, { chatrooms, sections, validUntil: Infinity });
    return sections;
  }

  const currentChannelSections = [];
  const otherChannelSections = [];
  const globalSections = [];
  const emojiSections = [];
  const seenChannelKeys = new Set();
  let validUntil = Infinity;

  const takePrevious = createPreviousMatcher(previousSections);
  const stabilizeSection = (candidate) => {
    if (!candidate) return null;

    const previous = takePrevious(candidate);
    if (!previous || previous === candidate) return candidate;

    return JSON.stringify(previous) === JSON.stringify(candidate) ? previous : candidate;
  };

  const getSetSection = (room, set, options) => {
    const { mode, sectionKind, sectionKey, sectionLabel, allowSubscriberEmotes, emoteFilter } = options;
    const cacheable = set !== null && (typeof set === "object" || typeof set === "function");
    const emotesSource = Array.isArray(set.emotes) ? set.emotes : null;
    const sectionUser = set?.user || (sectionKind === "channel" ? room?.streamerData?.user : null) || null;
    const roomId = room?.id;
    const slug = room?.slug;

    let entries = null;
    let entry = null;
    if (cacheable) {
      entries = setSectionCache.get(set);
      if (entries) {
        for (let i = 0; i < entries.length; i++) {
          const candidate = entries[i];
          if (
            candidate.mode === mode &&
            candidate.sectionKind === sectionKind &&
            candidate.sectionKey === sectionKey &&
            candidate.sectionLabel === sectionLabel &&
            candidate.allowSubscriberEmotes === allowSubscriberEmotes &&
            candidate.emotesSource === emotesSource &&
            candidate.roomId === roomId &&
            candidate.slug === slug &&
            candidate.user === sectionUser
          ) {
            entry = candidate;
            break;
          }
        }
      }
    }

    if (entry) {
      if (!entry.section) return null;
      const stabilized = stabilizeSection(entry.section);
      if (stabilized !== entry.section) entry.section = stabilized;
      return stabilized;
    }

    const built = buildSection(
      room,
      set,
      sectionKind,
      sectionKey,
      sectionLabel,
      allowSubscriberEmotes,
      emoteFilter,
    );
    const stabilized = stabilizeSection(built);

    if (cacheable) {
      if (!entries) {
        entries = [];
        setSectionCache.set(set, entries);
      }
      entries.push({
        mode,
        sectionKind,
        sectionKey,
        sectionLabel,
        allowSubscriberEmotes,
        emotesSource,
        roomId,
        slug,
        user: sectionUser,
        section: stabilized,
      });
    }

    return stabilized;
  };

  const activeSubscription = readSubscriptionState(activeRoom?.userChatroomInfo?.subscription, now);

  (activeRoom?.emotes || []).forEach((set) => {
    if (!set) return;

    const lowerName = (set?.name || "").toLowerCase();

    if (lowerName === "channel_set") {
      const sectionKey = `channel:${activeRoom.id}`;
      if (seenChannelKeys.has(sectionKey)) return;

      const sectionLabel =
        activeRoom.displayName ||
        activeRoom?.streamerData?.user?.username ||
        set?.user?.username ||
        "Channel Emotes";
      const section = getSetSection(activeRoom, set, {
        mode: "active-channel",
        sectionKind: "channel",
        sectionKey,
        sectionLabel,
        allowSubscriberEmotes: activeSubscription.active,
      });

      if (section) {
        seenChannelKeys.add(sectionKey);
        currentChannelSections.push(section);
        if (activeSubscription.expiresAt !== null && activeSubscription.expiresAt < validUntil) {
          validUntil = activeSubscription.expiresAt;
        }
      }
      return;
    }

    if (lowerName === "emojis") {
      const section = getSetSection(activeRoom, set, {
        mode: "active-emoji",
        sectionKind: "emoji",
        sectionKey: `emoji:${lowerName}`,
        sectionLabel: set?.name || "Emojis",
        allowSubscriberEmotes: true,
      });

      if (section) emojiSections.push(section);
      return;
    }

    const sectionKey = `global:${lowerName || set?.id || getFallbackSectionKey(set)}`;
    const section = getSetSection(activeRoom, set, {
      mode: "active-global",
      sectionKind: "global",
      sectionKey,
      sectionLabel: set?.name || "Kick Emotes",
      allowSubscriberEmotes: true,
    });

    if (section) globalSections.push(section);
  });

  chatrooms.forEach((room) => {
    if (!room || room.id === activeChatroomId) return;

    const subscription = readSubscriptionState(room?.userChatroomInfo?.subscription, now);
    if (!subscription.active) return;

    const channelSet = findChannelSet(room);
    if (!channelSet?.emotes?.length) return;

    const section = getSetSection(room, channelSet, {
      mode: "other-channel",
      sectionKind: "channel",
      sectionKey: `channel:${room.id}`,
      sectionLabel:
        room.displayName ||
        room?.streamerData?.user?.username ||
        channelSet?.user?.username ||
        "Channel Emotes",
      allowSubscriberEmotes: true,
      emoteFilter: subscribersOnlyFilter,
    });

    if (section) {
      otherChannelSections.push(section);
      if (subscription.expiresAt !== null && subscription.expiresAt < validUntil) {
        validUntil = subscription.expiresAt;
      }
    }
  });

  const nextSections = [
    ...currentChannelSections,
    ...otherChannelSections,
    ...globalSections,
    ...emojiSections,
  ];

  let sections = nextSections;
  if (Array.isArray(previousSections) && previousSections.length === nextSections.length) {
    let identical = true;
    for (let i = 0; i < nextSections.length; i++) {
      if (nextSections[i] !== previousSections[i]) {
        identical = false;
        break;
      }
    }
    if (identical) sections = previousSections;
  }

  setSharedResult(activeChatroomId, { chatrooms, sections, validUntil });
  return sections;
};

// One in-flight Kick emote request per room, shared by every hook instance that needs that room's emotes.
const pendingKickEmoteRequests = new Map();

const requestMissingKickEmotes = (chatroomId, slug) => {
  if (pendingKickEmoteRequests.has(chatroomId)) return;

  const request = window.app.kick
    .getEmotes(slug)
    .then((emoteData) => {
      if (!emoteData || !Array.isArray(emoteData)) return;

      useChatStore.setState((state) => ({
        chatrooms: state.chatrooms.map((room) => {
          // Emotes published while this request was in flight (deduplicated by the provider) take precedence.
          if (room.id === chatroomId && !room.emotes) {
            return { ...room, emotes: emoteData };
          }
          return room;
        }),
      }));
    })
    .catch((error) => {
      console.error("[Kick Emotes]: Error loading channel emotes:", error);
    })
    .finally(() => {
      pendingKickEmoteRequests.delete(chatroomId);
    });

  pendingKickEmoteRequests.set(chatroomId, request);
};

export const useAccessibleKickEmotes = (chatroomId) => {
  const chatrooms = useChatStore(useShallow((state) => state.chatrooms));
  // Selects only the slug of the active room while its emotes are missing, so the effect runs when that
  // changes rather than on every store update. A failed request is then not retried by unrelated updates.
  const missingEmotesSlug = useChatStore((state) => {
    const activeRoom = state.chatrooms?.find((room) => room?.id === chatroomId);
    return activeRoom && !activeRoom.emotes ? activeRoom.streamerData?.slug || null : null;
  });

  useEffect(() => {
    if (!missingEmotesSlug || !window.app?.kick?.getEmotes) return;
    requestMissingKickEmotes(chatroomId, missingEmotesSlug);
  }, [chatroomId, missingEmotesSlug]);

  return useMemo(() => computeAccessibleKickEmotes(chatrooms, chatroomId), [chatrooms, chatroomId]);
};

