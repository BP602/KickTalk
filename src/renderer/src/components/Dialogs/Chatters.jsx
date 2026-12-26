import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Virtuoso } from "react-virtuoso";
import { IconButton, Search, Toggletip, ToggletipButton, ToggletipContent } from "@carbon/react";
import { CaretRightIcon, InfoIcon, XIcon } from "@phosphor-icons/react";
import { useDebounceValue } from "../../utils/hooks";
import { KickBadges, StvBadges } from "../Cosmetics/Badges";
import { useViewerCount } from "../Chat/hooks/useViewerCount";
import { chatterSearch, chatterSections } from "./chatterSections";
import { useSettings } from "../../providers/SettingsProvider";
import { applyStvCosmeticSettings } from "../../utils/stvCosmeticSettings";
import { MAX_TWITCH_CHATTERS, applyListUpdate, hashList } from "@utils/chattersSync.js";

const compactCount = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const exactCount = new Intl.NumberFormat();
const rateCount = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 2 });
const exactRate = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
// Matches `.chatterListItem` in Chatters.scss.
const ROW_HEIGHT = 40;
const watchingStat = (viewers, live, unavailable) => {
  if (viewers !== null) return { value: compactCount.format(viewers), title: `${exactCount.format(viewers)} watching` };
  if (live === false) return { value: "Offline", title: "The channel is not live" };
  return unavailable;
};

// A username in its 7TV paint when it has one, as chat draws it, else in its Kick colour.
const UserName = ({ name, paint, color }) =>
  paint ? (
    <span className="chatterListItemPaint" style={{ backgroundImage: paint.backgroundImage, filter: paint.shadows || undefined }}>
      {name}
    </span>
  ) : (
    <span style={{ color }}>{name}</span>
  );

// A list squeezed by a longer one still shows this many rows, or a fifth of the window if that is less.
const MIN_ROWS = 3;

const Info = ({ label, children }) => (
  <Toggletip align="bottom" autoAlign className="chattersInfo">
    <ToggletipButton label={label}>
      <InfoIcon size={14} weight="fill" aria-hidden="true" />
    </ToggletipButton>
    <ToggletipContent>
      <p>{children}</p>
    </ToggletipContent>
  </Toggletip>
);

const Stat = ({ label, value, title, info = null }) => (
  <div className="chattersStat">
    <dt>
      {label}
      {info}
    </dt>
    <dd title={title}>{value}</dd>
  </div>
);

// A collapsible list under a header that stays put.
const Section = ({ id, title, shown, total, open, onToggle, info = null, children }) => (
  <section className="chattersSection">
    <div className="chattersSectionHead">
      <button type="button" className="chattersSectionToggle" aria-expanded={open} aria-controls={id} onClick={onToggle}>
        <CaretRightIcon size={12} weight="bold" aria-hidden="true" className="chattersSectionCaret" />
        <span>{title}</span>
        <span className="chattersSectionCount">{shown === total ? total : `${shown} of ${total}`}</span>
      </button>
      {info}
    </div>
    {open && children}
  </section>
);

// The body of an open section: as tall as its rows until the window runs out of room, then the flex layout shrinks it
// (down to MIN_ROWS) and Virtuoso scrolls.
const listSize = (rows) => ({
  flexBasis: rows * ROW_HEIGHT,
  minHeight: `min(${Math.min(rows, MIN_ROWS) * ROW_HEIGHT}px, 20vh)`,
});
const List = ({ id, items, itemKey, empty, renderItem }) => (
  <div id={id} className="chattersSectionBody" style={items.length ? listSize(items.length) : undefined}>
    {items.length ? (
      <Virtuoso
        style={{ height: "100%" }}
        fixedItemHeight={ROW_HEIGHT}
        totalCount={items.length}
        computeItemKey={(index) => itemKey(items[index])}
        itemContent={(index) => renderItem(items[index])}
        overscan={5}
        className="virtualChattersList"
      />
    ) : (
      <p className="chattersSectionEmpty">{empty}</p>
    )}
  </div>
);

const EMPTY = [];

const sameAppendPrefix = (previous, next) => {
  if (!Array.isArray(previous) || !Array.isArray(next) || next.length <= previous.length) return false;
  if (previous.length === 0) return true;
  return next[0] === previous[0] && next[previous.length - 1] === previous[previous.length - 1];
};

// Keeps the common chatter/7TV appends and 7TV style changes incremental instead of rebuilding both sections.
const useChatterSections = (chatters, stvUsers, query) => {
  const cache = useRef(null);
  return useMemo(() => {
    const previous = cache.current;
    if (previous && previous.query === query && previous.chatters === chatters && previous.stvUsers === stvUsers) {
      return previous.sections;
    }
    if (previous && previous.query === "" && query === "") {
      const chattersSame = previous.chatters === chatters;
      const chattersAppended = !chattersSame && sameAppendPrefix(previous.chatters, chatters);
      if (chattersSame || chattersAppended) {
        const stvChanged = previous.stvUsers !== stvUsers;
        const stvById = stvChanged
          ? new Map(stvUsers.map((user) => [user.kickId, user]))
          : previous.stvById;
        let chatted = previous.sections.chatted;
        if (stvChanged) {
          const keys = new Set([...previous.stvById.keys(), ...stvById.keys()]);
          for (const key of keys) {
            const before = previous.stvById.get(key) ?? null;
            const after = stvById.get(key) ?? null;
            if (before === after) continue;
            const index = previous.chatterIndex.get(String(key));
            if (index === undefined) continue;
            if (chatted === previous.sections.chatted) chatted = chatted.slice();
            chatted[index] = { ...chatted[index], stv: after };
          }
        }
        if (chattersAppended) {
          const appended = chatters.slice(previous.chatters.length);
          const rows = appended.map((chatter) => ({
            chatter,
            stv: stvById.get(String(chatter.id)) ?? null,
          }));
          chatted = chatted.concat(rows);
          appended.forEach((chatter, index) => {
            previous.chatterIndex.set(String(chatter.id), previous.chatters.length + index);
          });
        }
        const sections = {
          chatted,
          chattedTotal: chatters.length,
          watching: stvUsers,
          watchingTotal: stvUsers.length,
        };
        cache.current = { query, chatters, stvUsers, sections, stvById, chatterIndex: previous.chatterIndex };
        return sections;
      }
    }
    const stvById = new Map(stvUsers.map((user) => [user.kickId, user]));
    const sections = chatterSections(chatters, stvUsers, query);
    const chatterIndex = query === "" ? new Map(chatters.map((chatter, index) => [String(chatter.id), index])) : null;
    cache.current = { query, chatters, stvUsers, sections, stvById, chatterIndex };
    return sections;
  }, [chatters, stvUsers, query]);
};

const fullSnapshotFor = (update, data) => {
  if (data.kick && !(Array.isArray(update.kick?.chatters) && Array.isArray(update.kick?.stvUsers))) return false;
  if (update.kick !== undefined && !data.kick) return false;
  if (data.twitch && !(update.twitch && Array.isArray(update.twitch.chatters))) return false;
  if (update.twitch !== undefined && !data.twitch) return false;
  return true;
};

// Combined incoming messages over the sender's last 60 seconds. It follows the data and update events itself, so a
// rate-only update re-renders this line and not the lists.
const MessageRate = () => {
  const [rate, setRate] = useState(null);

  useEffect(() => {
    const dataCleanup = window.app.chattersDialog.onData(({ sessionId, messagesPerSecond }) =>
      setRate({ sessionId, value: messagesPerSecond }),
    );
    const updateCleanup = window.app.chattersDialog.onUpdate(({ sessionId, messagesPerSecond }) => {
      if (messagesPerSecond === undefined) return;
      setRate((prev) => (prev?.sessionId === sessionId ? { sessionId, value: messagesPerSecond } : prev));
    });
    return () => {
      dataCleanup();
      updateCleanup();
    };
  }, []);

  if (typeof rate?.value !== "number") return null;
  const help = `${exactRate.format(rate.value)} incoming messages per second, averaged over the last 60 seconds`;
  return (
    <>
      <p className="chattersRate" title={help} aria-describedby="chatters-rate-help">
        {rateCount.format(rate.value)} msg/s
      </p>
      <span id="chatters-rate-help" hidden>
        {help}
      </span>
    </>
  );
};


const Chatters = () => {
  const [chattersData, setChattersData] = useState(null);
  const [query, setQuery] = useDebounceValue("", 200);
  const [open, setOpen] = useState({ chatted: true, watching: false, twitch: true });
  const { settings } = useSettings();
  const sevenTV = settings?.sevenTV;
  const syncState = useRef({ data: null, sequence: 0, lists: null });

  useEffect(() => {
    const requestResync = (sessionId) => window.app.chattersDialog.requestResync?.(sessionId);
    const storeData = (data) => {
      const kickChatters = data?.kick ? { list: data.kick.chatters ?? EMPTY, hash: hashList(data.kick.chatters ?? EMPTY, "kick") } : null;
      const kickStvUsers = data?.kick ? { list: data.kick.stvUsers ?? EMPTY, hash: hashList(data.kick.stvUsers ?? EMPTY, "stv") } : null;
      const twitchChatters = data?.twitch
        ? { list: data.twitch.chatters ?? EMPTY, hash: hashList(data.twitch.chatters ?? EMPTY, "twitch") }
        : null;
      syncState.current = {
        data,
        sequence: Number.isSafeInteger(data?.sequence) ? data.sequence : 0,
        lists: { kickChatters, kickStvUsers, twitchChatters },
      };
      setChattersData(data);
    };
    const chattersDataCleanup = window.app.chattersDialog.onData(storeData);
    const updateCleanup = window.app.chattersDialog.onUpdate((update) => {
      const current = syncState.current;
      const previous = current.data;
      if (!previous || !update || update.sessionId !== previous.sessionId) return;
      const sequence = update.sequence;
      if (!Number.isSafeInteger(sequence) || sequence < 1) {
        requestResync(previous.sessionId);
        return;
      }
      if (sequence <= current.sequence) return;
      if (!update.kick && !update.twitch) {
        if (sequence > current.sequence + 1) {
          requestResync(previous.sessionId);
          return;
        }
        current.sequence = sequence;
        return;
      }
      if (sequence > current.sequence + 1 && !fullSnapshotFor(update, previous)) {
        requestResync(previous.sessionId);
        return;
      }
      let kick = previous.kick;
      let twitch = previous.twitch;
      const lists = { ...current.lists };
      if (update.kick !== undefined) {
        if (!previous.kick || !update.kick || update.kick.chatroomId !== previous.kick.chatroomId) {
          requestResync(previous.sessionId);
          return;
        }
        let nextKick = previous.kick;
        if (update.kick.chatters !== undefined) {
          const next = applyListUpdate(lists.kickChatters, update.kick.chatters, "kick");
          if (!next) {
            requestResync(previous.sessionId);
            return;
          }
          lists.kickChatters = next;
          if (next.list !== previous.kick.chatters) nextKick = { ...nextKick, chatters: next.list };
        }
        if (update.kick.stvUsers !== undefined) {
          const next = applyListUpdate(lists.kickStvUsers, update.kick.stvUsers, "stv");
          if (!next) {
            requestResync(previous.sessionId);
            return;
          }
          lists.kickStvUsers = next;
          if (next.list !== previous.kick.stvUsers) nextKick = { ...nextKick, stvUsers: next.list };
        }
        kick = nextKick;
      }
      if (update.twitch !== undefined) {
        if (!previous.twitch || !update.twitch || typeof update.twitch !== "object") {
          requestResync(previous.sessionId);
          return;
        }
        const twitchUpdate = update.twitch;
        const nextTwitch = { ...previous.twitch };
        if (twitchUpdate.status !== undefined) {
          if (!["ready", "signed-out", "room-closed"].includes(twitchUpdate.status)) {
            requestResync(previous.sessionId);
            return;
          }
          nextTwitch.status = twitchUpdate.status;
        }
        if (Object.hasOwn(twitchUpdate, "live")) nextTwitch.live = twitchUpdate.live;
        if (Object.hasOwn(twitchUpdate, "viewers")) nextTwitch.viewers = twitchUpdate.viewers;
        if (twitchUpdate.status !== undefined && twitchUpdate.status !== "ready" && twitchUpdate.chatters === undefined) {
          requestResync(previous.sessionId);
          return;
        }
        if (twitchUpdate.chatters !== undefined) {
          const next = applyListUpdate(lists.twitchChatters, twitchUpdate.chatters, "twitch", MAX_TWITCH_CHATTERS);
          if (!next) {
            requestResync(previous.sessionId);
            return;
          }
          lists.twitchChatters = next;
          nextTwitch.chatters = next.list;
        }
        twitch = nextTwitch;
      }
      if (kick === previous.kick && twitch === previous.twitch) {
        current.sequence = sequence;
        return;
      }
      const nextData = {
        ...previous,
        ...(kick !== previous.kick ? { kick } : null),
        ...(twitch !== previous.twitch ? { twitch } : null),
      };
      current.data = nextData;
      current.sequence = sequence;
      current.lists = lists;
      syncState.current = current;
      setChattersData(nextData);
    });
    return () => {
      chattersDataCleanup();
      updateCleanup();
    };
  }, []);

  const { kick, twitch } = chattersData ?? {};
  const livestreamId = kick?.livestreamId ?? null;
  const viewers = useViewerCount(livestreamId, kick?.viewers);
  const kickWatching = watchingStat(viewers, Boolean(livestreamId), {
    value: "Hidden",
    title: "The streamer hides the viewer count",
  });
  const twitchWatching = twitch && watchingStat(twitch.viewers, twitch.live, {
    value: "Unavailable",
    title: twitch.status === "signed-out" ? "Sign in to Twitch to see the viewer count" : "No Twitch viewer count available",
  });
  const kickChatters = kick?.chatters ?? EMPTY;
  // Collected by the chat window since it opened the channel; see utils/stvChannelPresence.js.
  const stvUsers = kick?.stvUsers ?? EMPTY;
  const sections = useChatterSections(kickChatters, stvUsers, query);
  const twitchChatters = twitch?.chatters ?? EMPTY;
  const filteredTwitchChatters = useMemo(() => {
    if (!query) return twitchChatters;
    const matches = chatterSearch(query);
    return twitchChatters.filter(({ displayName, username }) => matches(displayName, username));
  }, [query, twitchChatters]);

  const handleOpenUserDialog = useCallback(
    async (username) => {
      const user = await window.app.kick.getUserChatroomInfo(kick.name, username);
      if (!user?.data?.id) return;

      const sender = {
        id: user.data.id,
        username: user.data.username,
        slug: user.data.slug,
      };

      window.app.userDialog.open({
        sender,
        fetchedUser: user?.data,
        chatroomId: kick.chatroomId,
        sevenTVEmotes: kick.channel7TVEmotes,
        subscriberBadges: kick.subscriberBadges,
        userChatroomInfo: kick.userChatroomInfo,
        cords: [0, 300],
      });
    },
    [kick],
  );

  const renderChatter = ({ chatter, stv }) => {
    const style = applyStvCosmeticSettings(stv, sevenTV);
    return (
      <button onClick={() => handleOpenUserDialog(chatter.username)} className="chatterListItem">
        <div className="chatterListItemUser">
          {style?.badge || chatter?.identity?.badges?.length ? (
            <div className="chatterListItemBadges">
              {style?.badge && <StvBadges badge={style.badge} tooltip={false} />}
              <KickBadges
                badges={chatter?.identity?.badges}
                subscriberBadges={kick.subscriberBadges}
                tooltip={false}
              />
            </div>
          ) : null}
          <UserName name={chatter.username} paint={style?.paint} color={chatter?.identity?.color} />
        </div>
        {stv && (
          <span className="chatterListItemStv" title="Also watching with 7TV">
            7TV
          </span>
        )}
        <span className="chatterListItemOpenBtn">OPEN</span>
      </button>
    );
  };

  const renderStvUser = (user) => {
    const style = applyStvCosmeticSettings(user, sevenTV);
    return (
      <button onClick={() => handleOpenUserDialog(user.username)} className="chatterListItem">
        <div className="chatterListItemUser">
          {style.badge && (
            <div className="chatterListItemBadges">
              <StvBadges badge={style.badge} tooltip={false} />
            </div>
          )}
          <UserName name={user.displayName} paint={style.paint} />
        </div>
        <span className="chatterListItemOpenBtn">OPEN</span>
      </button>
    );
  };

  const twitchSessionId = chattersData?.sessionId;
  const renderTwitchChatter = ({ id, username, displayName }) => (
    <button onClick={() => window.app.chattersDialog.openTwitchUser(twitchSessionId, id)} className="chatterListItem">
      <div className="chatterListItemUser">
        <span dir="auto">{displayName}</span>
        {displayName.toLowerCase() !== username.toLowerCase() && (
          <span className="chatterListItemLogin">@{username}</span>
        )}
      </div>
      <span className="chatterListItemOpenBtn">OPEN</span>
    </button>
  );

  const toggle = (section) => setOpen((prev) => ({ ...prev, [section]: !prev[section] }));
  const searchLabel = kick ? "Search chatters and 7TV viewers" : "Search chatters";
  const twitchEmpty = twitch?.status === "signed-out"
    ? "Sign in to Twitch to see people chatting."
    : twitch?.status === "room-closed"
      ? "This Twitch chat is closed."
      : query ? "No matches" : "Nobody has chatted in recent Twitch messages.";

  return (
    <div className="chattersContainer">
      <div className="chattersHead">
        <div className="chattersHeadMain">
          <h2>
            Chatters
            {kick?.name && <span>{kick.name}</span>}
            {twitch && <span>{twitch.name}</span>}
          </h2>
          <MessageRate />
        </div>

        <IconButton
          kind="ghost"
          size="sm"
          label="Close"
          align="bottom-end"
          wrapperClasses="chattersCloseBtn"
          onClick={() => window.app.chattersDialog.close()}
        >
          <XIcon weight="bold" size={16} aria-hidden="true" />
        </IconButton>
      </div>

      {(kick || twitch) && (
        <dl className={kick && twitch ? "chattersStats chattersStatsPaired" : "chattersStats"}>
          {kick && <Stat label={twitch ? "Kick watching" : "Watching"} {...kickWatching} />}
          {twitch && <Stat label={kick ? "Twitch watching" : "Watching"} {...twitchWatching} />}
          {kick && (
            <>
              <Stat
                label={twitch ? "Kick chatted" : "Chatted"}
                value={exactCount.format(sections.chattedTotal)}
                info={
                  <Info label="Why fewer people chatted than watch">
                    Kick shares how many people watch, not who they are. Only people seen in chat since KickTalk opened this room
                    are listed, including the recent messages it loaded.
                  </Info>
                }
              />
              <Stat label={twitch ? "Kick on 7TV" : "On 7TV"} value={exactCount.format(stvUsers.length)} />
            </>
          )}
        </dl>
      )}

      <div className="chattersSearch">
        <Search
          id="chatters-search"
          size="sm"
          labelText={searchLabel}
          placeholder={searchLabel}
          closeButtonLabelText="Clear search"
          onChange={(e) => setQuery(e.target.value.trim())}
        />
      </div>

      <div className="chattersSections">
        {kick && (
          <>
            <Section
              id="chatters-chatted"
              title={twitch ? "Kick chatters" : "Chatted"}
              shown={sections.chatted.length}
              total={sections.chattedTotal}
              open={open.chatted}
              onToggle={() => toggle("chatted")}>
              <List
                id="chatters-chatted"
                items={sections.chatted}
                itemKey={({ chatter }) => chatter.id}
                empty={query ? "No matches" : "Nobody has chatted yet."}
                renderItem={renderChatter}
              />
            </Section>

            <Section
              id="chatters-watching"
              title="Watching with 7TV"
              shown={sections.watching.length}
              total={sections.watchingTotal}
              open={open.watching}
              onToggle={() => toggle("watching")}
              info={
                <Info label="About 7TV viewers">
                  People 7TV reports in this channel since KickTalk opened it. 7TV only reports users with a badge, paint or
                  personal emotes, you included. Anyone who also chatted is in both lists, with a 7TV mark under Chatted.
                </Info>
              }>
              <List
                id="chatters-watching"
                items={sections.watching}
                itemKey={(user) => user.kickId}
                empty={query ? "No matches" : "Nobody seen yet. 7TV users appear here as their clients report them."}
                renderItem={renderStvUser}
              />
            </Section>
          </>
        )}

        {twitch && (
          <Section
            id="chatters-twitch"
            title="Twitch chatters"
            shown={filteredTwitchChatters.length}
            total={twitchChatters.length}
            open={open.twitch}
            onToggle={() => toggle("twitch")}>
            <p className="chattersListNote">People seen in recent retained Twitch messages, not a viewer list.</p>
            <List
              id="chatters-twitch"
              items={filteredTwitchChatters}
              itemKey={(chatter) => chatter.id}
              empty={twitchEmpty}
              renderItem={renderTwitchChatter}
            />
          </Section>
        )}
      </div>
    </div>
  );
};

export default Chatters;
