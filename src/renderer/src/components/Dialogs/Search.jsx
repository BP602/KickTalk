import { IconButton, Search as CarbonSearch } from "@carbon/react";
import "../../assets/styles/components/Chat/Message.scss";
import { memo, useCallback, useEffect, useState, useMemo, useRef } from "react";
import { Virtuoso } from "react-virtuoso";
import { useDebounceValue } from "../../utils/hooks";
import { XIcon } from "@phosphor-icons/react";
import RegularMessage from "../Messages/RegularMessage";
import TwitchMessage from "../Messages/TwitchMessage";
import { filterSearchRows, isTwitchSearchRow, searchRowKey, searchRowsByQuery } from "./chatSearch";

const PLATFORM_LABELS = { kick: "Kick", twitch: "Twitch" };

// Show the first result immediately, but coalesce rapid typing.
const SEARCH_DEBOUNCE_OPTIONS = { leading: true, trailing: true };
const LAST_RESULT = { index: "LAST", align: "end" };

// A Twitch row is read-only here: native badges, the room's emotes and the sender's cosmetics come from the snapshot.
const TwitchResult = memo(({ message, twitch, settings }) => {
  const userStyle = twitch.userStyles?.[message.sender?.id];
  const detached = useMemo(() => ({ emoteSets: twitch.emoteSets, userStyle }), [twitch.emoteSets, userStyle]);
  return (
    <TwitchMessage
      message={message}
      room={twitch.room}
      badges={twitch.badges}
      settings={settings}
      type="dialog"
      detached={detached}
    />
  );
});
TwitchResult.displayName = "TwitchResult";

const Search = () => {
  const [searchData, setSearchData] = useState(null);
  const [messages, setMessages] = useState([]);
  const [inputKey, setInputKey] = useState(0);
  const [debouncedValue, setDebouncedValue] = useDebounceValue("", 100, SEARCH_DEBOUNCE_OPTIONS);
  const virtuosoRef = useRef(null);
  const inputRef = useRef(null);

  const eventVisibility = searchData?.settings?.chatrooms?.eventVisibility;
  const combined = searchData?.scope === "combined";

  // Only the rooms and platforms the snapshot names; a reopened window never keeps rows of an earlier scope.
  const rows = useMemo(
    () =>
      filterSearchRows(
        messages,
        {
          kickId: searchData?.scope === "twitch" ? null : searchData?.chatroomId,
          twitchId: searchData?.scope === "kick" ? null : searchData?.twitch?.room?.id,
        },
        eventVisibility,
      ),
    [messages, searchData?.scope, searchData?.chatroomId, searchData?.twitch?.room?.id, eventVisibility],
  );

  const filteredMessages = useMemo(() => searchRowsByQuery(rows, debouncedValue), [rows, debouncedValue]);

  useEffect(() => {
    const handleData = ({ messages, scope, twitch, ...kick }) => {
      // Replace everything: a reopened window shows the new scope, never rows or emotes of the previous tab.
      setSearchData({ scope: scope ?? "kick", twitch, ...kick });
      setMessages(messages ?? []);
      setDebouncedValue("");
      setDebouncedValue.flush();
      setInputKey((key) => key + 1);
    };

    const searchDataCleanup = window.app.searchDialog.onData(handleData);
    return () => {
      searchDataCleanup();
    };
  }, [setDebouncedValue]);

  useEffect(() => {
    const timer = setTimeout(() => inputRef.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [inputKey]);

  useEffect(() => {
    if (!filteredMessages.length) return;
    const frame = requestAnimationFrame(() => virtuosoRef.current?.scrollToIndex(LAST_RESULT));
    return () => cancelAnimationFrame(frame);
  }, [filteredMessages]);

  const handleOpenUserDialog = useCallback(
    async (e, username) => {
      e.preventDefault();

      const user = await window.app.kick.getUserChatroomInfo(searchData?.chatroomName, username);

      if (!user?.data?.id) return;

      const sender = {
        id: user.data.id,
        username: user.data.username,
        slug: user.data.slug,
      };

      window.app.userDialog.open({
        sender,
        fetchedUser: user?.data,
        chatroomId: searchData?.chatroomId,
        sevenTVEmotes: searchData?.sevenTVEmotes,
        subscriberBadges: searchData?.subscriberBadges,
        userChatroomInfo: searchData?.userChatroomInfo,
        cords: [0, 300],
      });
    },
    [searchData],
  );

  const MessageItem = useCallback(
    (index, message) => {
      const platform = isTwitchSearchRow(message) ? "twitch" : "kick";

      return (
        <div className="searchResultItem" data-platform={platform}>
          {combined && (
            <span className="searchResultPlatform" data-platform={platform}>
              {PLATFORM_LABELS[platform]}
            </span>
          )}
          <div className="searchResultItemContent">
            {platform === "twitch" ? (
              <TwitchResult message={message} twitch={searchData.twitch} settings={searchData?.settings} />
            ) : (
              <RegularMessage
                message={message}
                sevenTVEmotes={searchData?.sevenTVEmotes}
                subscriberBadges={searchData?.subscriberBadges}
                chatroomId={searchData?.chatroomId}
                userChatroomInfo={searchData?.userChatroomInfo}
                filteredKickTalkBadges={searchData?.filteredKickTalkBadges}
                userStyle={searchData?.userStyle}
                handleOpenUserDialog={handleOpenUserDialog}
                type="message"
                chatroomName={searchData?.chatroomSlug}
                isSearch={true}
                settings={searchData?.settings}
              />
            )}
          </div>
        </div>
      );
    },
    [combined, handleOpenUserDialog, searchData],
  );

  const roomNames = [
    searchData?.scope !== "twitch" && searchData?.chatroomName,
    searchData?.scope !== "kick" && (searchData?.twitch?.room?.displayName || searchData?.twitch?.room?.username),
  ].filter(Boolean);

  return (
    <div className="searchDialogContainer">
      <div className="searchDialogHead">
        <h2>
          <p>
            Searching History in{" "}
            {roomNames.map((name, index) => (
              <span key={index}>{name}</span>
            ))}
          </p>
          <p>
            Messages:{" "}
            {debouncedValue ? (
              <>
                <span>{filteredMessages.length}</span> of <span>{rows.length}</span>
              </>
            ) : (
              <span>{rows.length}</span>
            )}
          </p>
        </h2>
        <IconButton
          kind="ghost"
          size="sm"
          label="Close"
          align="bottom-end"
          wrapperClasses="searchDialogCloseBtn"
          onClick={() => window.app.searchDialog.close()}
        >
          <XIcon weight="bold" size={16} aria-hidden="true" />
        </IconButton>
      </div>

      <div className="searchInput">
        <CarbonSearch
          key={inputKey}
          id="history-search"
          labelText="Search messages"
          placeholder="Search messages..."
          size="md"
          closeButtonLabelText="Clear search"
          onChange={(e) => setDebouncedValue(e.target.value.trim())}
          onClear={() => setDebouncedValue("")}
          ref={inputRef}
        />
      </div>

      <div className="searchResults">
        {!filteredMessages?.length && debouncedValue ? (
          <div className="searchResultItem">
            <span>No messages found</span>
          </div>
        ) : (
          <Virtuoso
            key={inputKey}
            ref={virtuosoRef}
            initialTopMostItemIndex={LAST_RESULT}
            style={{ height: "100%" }}
            data={filteredMessages}
            computeItemKey={(index, message) => searchRowKey(message)}
            itemContent={MessageItem}
            overscan={5}
            className="virtualSearchResults"
          />
        )}
      </div>
    </div>
  );
};

export default Search;
