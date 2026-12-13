import { useCallback, useEffect, useMemo, useState } from "react";
import { Virtuoso } from "react-virtuoso";
import { IconButton, Search, Toggletip, ToggletipButton, ToggletipContent } from "@carbon/react";
import { CaretRightIcon, InfoIcon, XIcon } from "@phosphor-icons/react";
import { useDebounceValue } from "../../utils/hooks";
import { KickBadges, StvBadges } from "../Cosmetics/Badges";
import { useViewerCount } from "../Chat/hooks/useViewerCount";
import { chatterSections } from "./chatterSections";
import { useSettings } from "../../providers/SettingsProvider";
import { applyStvCosmeticSettings } from "../../utils/stvCosmeticSettings";

const compactCount = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const exactCount = new Intl.NumberFormat();
// Matches `.chatterListItem` in Chatters.scss.
const ROW_HEIGHT = 40;
// The Watching figure, or why there is none. The store keeps `streamerData.livestream` only while the channel is live,
// and Kick can hide the count of a live stream.
const watchingStat = (data, livestreamId, viewers) => {
  if (!data) return { value: "\u00a0", title: undefined };
  if (viewers !== null) return { value: compactCount.format(viewers), title: `${exactCount.format(viewers)} watching` };
  if (!livestreamId) return { value: "Offline", title: "The channel is not live" };
  return { value: "Hidden", title: "The streamer hides the viewer count" };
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

const NO_STV_USERS = [];

const Chatters = () => {
  const [chattersData, setChattersData] = useState(null);
  const [query, setQuery] = useDebounceValue("", 200);
  const [open, setOpen] = useState({ chatted: true, watching: false });
  const { settings } = useSettings();
  const sevenTV = settings?.sevenTV;

  useEffect(() => {
    const chattersDataCleanup = window.app.chattersDialog.onData(setChattersData);
    const updateCleanup = window.app.chattersDialog.onUpdate(({ chatters, stvUsers }) =>
      setChattersData((prev) => (prev ? { ...prev, chatters, stvUsers } : prev)),
    );
    return () => {
      chattersDataCleanup();
      updateCleanup();
    };
  }, []);

  const livestreamId = chattersData?.streamerData?.livestream?.id ?? null;
  const viewers = useViewerCount(livestreamId, chattersData?.viewers);
  const watching = watchingStat(chattersData, livestreamId, viewers);
  // Collected by the chat window since it opened the channel; see utils/stvChannelPresence.js.
  const stvUsers = chattersData?.stvUsers ?? NO_STV_USERS;
  const sections = useMemo(
    () => chatterSections(chattersData?.chatters ?? [], stvUsers, query),
    [chattersData?.chatters, stvUsers, query],
  );

  const handleOpenUserDialog = useCallback(
    async (username) => {
      const user = await window.app.kick.getUserChatroomInfo(chattersData?.streamerData?.user?.username, username);
      if (!user?.data?.id) return;

      const sender = {
        id: user.data.id,
        username: user.data.username,
        slug: user.data.slug,
      };

      window.app.userDialog.open({
        sender,
        fetchedUser: user?.data,
        chatroomId: chattersData?.chatroomId,
        sevenTVEmotes: chattersData?.channel7TVEmotes,
        subscriberBadges: chattersData?.streamerData?.subscriber_badges,
        userChatroomInfo: chattersData?.userChatroomInfo,
        cords: [0, 300],
      });
    },
    [chattersData],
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
                subscriberBadges={chattersData?.streamerData?.subscriber_badges}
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

  const toggle = (section) => setOpen((prev) => ({ ...prev, [section]: !prev[section] }));

  return (
    <div className="chattersContainer">
      <div className="chattersHead">
        <h2>
          Chatters <span>{chattersData?.streamerData?.user?.username || ""}</span>
        </h2>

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

      <dl className="chattersStats">
        <Stat label="Watching" value={watching.value} title={watching.title} />
        <Stat
          label="Chatted"
          value={exactCount.format(sections.chattedTotal)}
          info={
            <Info label="Why fewer people chatted than watch">
              Kick shares how many people watch, not who they are. Only people seen in chat since KickTalk opened this room
              are listed, including the recent messages it loaded.
            </Info>
          }
        />
        <Stat label="On 7TV" value={exactCount.format(stvUsers.length)} />
      </dl>

      <div className="chattersSearch">
        <Search
          id="chatters-search"
          size="sm"
          labelText="Search chatters and 7TV viewers"
          placeholder="Search chatters and 7TV viewers"
          closeButtonLabelText="Clear search"
          onChange={(e) => setQuery(e.target.value.trim())}
        />
      </div>

      <div className="chattersSections">
        <Section
          id="chatters-chatted"
          title="Chatted"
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
      </div>
    </div>
  );
};

export default Chatters;
