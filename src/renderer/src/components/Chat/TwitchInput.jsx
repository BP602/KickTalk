import "../../assets/styles/components/Chat/Input.scss";
import "../../assets/styles/components/Chat/TwitchInput.scss";
import clsx from "clsx";
import { IconButton } from "@carbon/react";
import { ArrowElbowDownLeftIcon, CaretDownIcon, SmileyIcon, XIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import useChatStore from "../../providers/ChatProvider";
import useClickOutside from "../../utils/useClickOutside";
import { useTwitchStvEmotes } from "../../utils/twitchStvEmotes";
import EmoteImage from "../Cosmetics/EmoteImage";
import { observedTwitchChatters } from "../Dialogs/chatterSections";
import ChatModeIndicator from "./Input/ChatModeIndicator";
import { getTwitchChatModes } from "./Input/chatModes";
import { twitchSendFailureText } from "../../utils/twitchSendFailures";
import { COUNTER_FROM, MAX_MESSAGE_LENGTH as MAX_LENGTH, countCodePoints } from "../../utils/messageLimit";

const SHARED_CHAT_NOTICE = "Twitch Shared Chat may show your message in other Twitch channels in the session.";
const TOO_LONG = "This emote would exceed Twitch’s 500 character limit.";
// `:name` suggests emotes and `@name` suggests chatters, for the word that ends at the caret.
const TRIGGER = /(?:^|\s)([:@])(\S*)$/;
const EMOTE_SUGGESTIONS = 20;
const CHATTER_SUGGESTIONS = 10;
const HISTORY_LIMIT = 100;
// Drawer sections render this many emotes, then this many more each time the end scrolls into view.
const DRAWER_PAGE = 60;
const EMPTY = Object.freeze([]);

// Sent messages per room for ArrowUp/ArrowDown recall, kept for the session like the Kick composer's. `index` is the
// recalled entry while browsing and `stash` the draft that browsing replaced.
const sentHistory = new Map();

function historyFor(id) {
  let history = sentHistory.get(id);
  if (!history) sentHistory.set(id, (history = { sent: [], index: undefined, stash: "" }));
  return history;
}

function stopBrowsing(id) {
  const history = sentHistory.get(id);
  if (!history) return;
  history.index = undefined;
  history.stash = "";
}

// Exact names first, then prefixes, then any other match, each alphabetically.
function searchEmotes(emotes, query) {
  const needle = query.toLowerCase();
  const ranked = [];
  for (const emote of emotes) {
    const name = emote.name.toLowerCase();
    if (!name.includes(needle)) continue;
    ranked.push({ emote, rank: name === needle ? 0 : name.startsWith(needle) ? 1 : 2 });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.emote.name.localeCompare(b.emote.name));
  return ranked.slice(0, EMOTE_SUGGESTIONS).map(({ emote }) => emote);
}

function searchChatters(rows, query) {
  const needle = query.toLowerCase();
  const ranked = [];
  for (const chatter of observedTwitchChatters(rows)) {
    const names = [chatter.username.toLowerCase(), chatter.displayName.toLowerCase()];
    if (!names.some((name) => name.includes(needle))) continue;
    ranked.push({ chatter, rank: names.some((name) => name.startsWith(needle)) ? 0 : 1 });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.chatter.username.localeCompare(b.chatter.username));
  return ranked.slice(0, CHATTER_SUGGESTIONS).map(({ chatter }) => chatter);
}

const selectionKey = (value, start, end) => `${start}:${end}:${value}`;

const DrawerEmote = ({ emote, onPick }) => (
  <button
    type="button"
    className="emoteItem"
    aria-label={emote.name}
    title={emote.name}
    onClick={() => onPick(emote.name)}>
    {emote.platform === "7tv" ? (
      <EmoteImage type="stv" id={emote.id} file={emote.file} alt="" loading="lazy" decoding="async" />
    ) : (
      <img loading="lazy" src={emote.url} alt="" />
    )}
  </button>
);

// One collapsible group of the drawer. Large sets render in pages so opening the drawer stays cheap.
const DrawerSection = ({ title, emotes, onPick, children }) => {
  const [open, setOpen] = useState(true);
  const [visible, setVisible] = useState(() => (typeof IntersectionObserver === "undefined" ? Infinity : DRAWER_PAGE));
  const sentinel = useRef(null);
  const more = open && visible < emotes.length;

  useEffect(() => {
    const node = sentinel.current;
    if (!more || !node) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setVisible((count) => count + DRAWER_PAGE);
      },
      { rootMargin: "120px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [more, visible]);

  return (
    <div className={clsx("dialogBodySection", open && "opened")}>
      <div className="dialogRowHead">
        <span>{title}</span>
        <button
          type="button"
          className="dialogRowHeadBtn"
          aria-expanded={open}
          aria-label={`${open ? "Collapse" : "Expand"} ${title}`}
          onClick={() => setOpen(!open)}>
          <CaretDownIcon size={20} weight="bold" aria-hidden="true" />
        </button>
      </div>
      {children}
      {emotes.length > 0 && (
        <div className="emoteItems">
          {emotes.slice(0, visible).map((emote, index) => (
            <DrawerEmote key={`${emote.id}-${index}`} emote={emote} onPick={onPick} />
          ))}
          {more && <div ref={sentinel} className="loadMoreTrigger" />}
        </div>
      )}
    </div>
  );
};

const setTitle = (set) =>
  set?.setInfo?.name ||
  (set?.type === "global" ? "7TV Global" : set?.type === "personal" ? "7TV Personal" : "7TV Channel");

const EmoteDrawer = ({ native, loading, failed, stvSets, onPick, onClose }) => {
  const [search, setSearch] = useState("");
  const needle = search.trim().toLowerCase();
  const filter = useCallback(
    (emotes) => (needle ? emotes.filter((emote) => emote.name.toLowerCase().includes(needle)) : emotes),
    [needle],
  );
  const twitch = useMemo(() => filter(native), [filter, native]);
  const sevenTV = useMemo(
    () =>
      stvSets
        .map((set, index) => ({
          key: `${set?.setInfo?.id ?? set?.type}-${index}`,
          title: setTitle(set),
          emotes: filter(
            (set?.emotes ?? EMPTY)
              .filter((emote) => emote?.id && emote.name)
              .map((emote) => ({ ...emote, platform: "7tv" })),
          ),
        }))
        .filter((section) => section.emotes.length),
    [filter, stvSets],
  );

  return (
    <div
      className="emoteDialog show twitchEmoteDialog"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onClose();
      }}>
      <div className="dialogHead">
        <input
          type="search"
          className="twitchEmoteSearch"
          aria-label="Search emotes"
          placeholder="Search emotes"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.preventDefault();
          }}
        />
      </div>
      <div className="dialogBody">
        <DrawerSection title="Twitch" emotes={twitch} onPick={onPick}>
          {failed ? (
            <p className="twitchEmoteStatus">Twitch emotes couldn’t be loaded.</p>
          ) : loading ? (
            <p className="twitchEmoteStatus">Loading emotes…</p>
          ) : (
            !twitch.length && <p className="twitchEmoteStatus">No Twitch emotes found.</p>
          )}
        </DrawerSection>
        {sevenTV.map(({ key, title, emotes }) => (
          <DrawerSection key={key} title={title} emotes={emotes} onPick={onPick} />
        ))}
      </div>
    </div>
  );
};

const Suggestions = ({ listId, trigger, items, selected, onPick, onHover }) => {
  const list = useRef(null);

  useEffect(() => {
    list.current?.querySelector(".inputSuggestion.selected")?.scrollIntoView?.({ block: "nearest" });
  }, [selected, items]);

  return (
    <div className="inputSuggestionsWrapper show twitchSuggestions" ref={list}>
      <div className="inputSuggestions" id={listId} role="listbox" aria-label={trigger === ":" ? "Emotes" : "Chatters"}>
        {items.map((item, index) => (
          <div
            key={trigger === ":" ? `${item.platform}-${item.type ?? ""}-${item.id}-${index}` : item.id}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={index === selected}
            className={clsx("inputSuggestion", index === selected && "selected")}
            // Keep the caret in the textarea; the click inserts at the word being completed.
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => onHover(index)}
            onClick={() => onPick(item)}>
            {trigger === ":" && (
              <div className="inputSuggestionImage">
                {item.platform === "7tv" ? (
                  <EmoteImage type="stv" id={item.id} file={item.file} alt="" loading="lazy" decoding="async" />
                ) : (
                  <img src={item.url} alt="" loading="lazy" />
                )}
              </div>
            )}
            <div className="inputSuggestionInfo">
              <span>{trigger === ":" ? item.name : item.displayName}</span>
              {trigger === ":" ? (
                <div className="emoteTags">
                  {item.type && <span>{item.type.toUpperCase()}</span>}
                  <span>{item.platform === "7tv" ? "7TV" : "TWITCH"}</span>
                </div>
              ) : (
                item.displayName.toLowerCase() !== item.username.toLowerCase() && (
                  <div className="emoteTags">
                    <span>{item.username}</span>
                  </div>
                )
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

export default function TwitchInput({
  room,
  showInfoBar,
  autoFocus,
  reply,
  onClearReply,
  onDraftChange,
  edit,
  onFinishEdit,
  sameReply,
  leading,
  showSend = false,
  placeholder: defaultPlaceholder = "Send a message...",
}) {
  const { id, broadcasterId } = room;
  const accountId = useChatStore((state) => state.twitchStatus?.account?.id);
  const configured = useChatStore((state) => state.twitchStatus?.configured);
  const chatSettings = useChatStore((state) => showInfoBar ? state.twitchChatSettings[id] : null);
  // The keyed edit session never writes over the room draft, including a draft in another pane.
  const [correction, setCorrection] = useState(edit?.content);
  const roomDraft = useChatStore((state) => state.draftMessages.get(id) ?? "");
  const saveRoomDraft = useChatStore((state) => state.saveDraftMessage);
  const draft = edit ? correction : roomDraft;
  const saveDraft = (value) => edit ? setCorrection(value) : saveRoomDraft(id, value);
  const missingParent = edit?.reply && !reply;
  const draftLength = useMemo(() => countCodePoints(draft), [draft]);
  // Typed, recalled, completed and emote edits all land in `draft`; only a change of emptiness reaches the parent.
  const hasDraft = draft !== "";
  useEffect(() => {
    onDraftChange?.(hasDraft);
  }, [hasDraft, onDraftChange]);
  const tooLong = draftLength > MAX_LENGTH;
  const textarea = useRef(null);
  const drawer = useRef(null);
  const mounted = useRef(false);
  const sending = useRef(false);
  const pendingCaret = useRef(null);
  const lastSelection = useRef("");
  const tabCycle = useRef(null);
  const listId = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);
  const [showEmotes, setShowEmotes] = useState(false);
  // Native emotes load on first focus or drawer open; a list or failure belongs to the broadcaster it was loaded for.
  const [wantEmotes, setWantEmotes] = useState(false);
  const loadEmotes = useChatStore((state) => state.loadTwitchEmotes);
  const emoteState = useChatStore((state) => state.twitchEmotes?.[id]);
  const [query, setQuery] = useState(null);
  const [selected, setSelected] = useState(0);
  const nativeList = emoteState?.list ?? null;
  const emoteError = !nativeList && !!emoteState?.failed;
  const stvSets = useTwitchStvEmotes(id);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (reply) textarea.current?.focus();
  }, [reply]);

  useEffect(() => {
    tabCycle.current = null;
    setQuery(null);
    return () => stopBrowsing(id);
  }, [id]);

  useEffect(() => {
    if (accountId && wantEmotes) void loadEmotes(id);
  }, [accountId, wantEmotes, loadEmotes, id]);

  // Applies the caret a programmatic edit asked for once the textarea shows the new value.
  useLayoutEffect(() => {
    const target = pendingCaret.current;
    const field = textarea.current;
    if (!target || !field || field.value !== target.value) return;
    pendingCaret.current = null;
    field.setSelectionRange(target.caret, target.caret);
  }, [draft]);

  const allEmotes = useMemo(() => {
    const list = nativeList ? nativeList.map((emote) => ({ ...emote, platform: "twitch" })) : [];
    for (const set of stvSets) {
      for (const emote of set?.emotes ?? EMPTY) {
        if (emote?.id && emote.name) list.push({ ...emote, platform: "7tv", type: emote.type ?? set.type });
      }
    }
    return list;
  }, [nativeList, stvSets]);

  const emoteNames = useMemo(
    () => [...new Set(allEmotes.map((emote) => emote.name))].sort((a, b) => a.localeCompare(b)),
    [allEmotes],
  );

  const suggestions = useMemo(() => {
    if (!query) return EMPTY;
    if (query.trigger === ":") return searchEmotes(allEmotes, query.text);
    return searchChatters(useChatStore.getState().messages[id] ?? EMPTY, query.text);
  }, [query, allEmotes, id]);
  const suggesting = suggestions.length > 0;
  const selectedIndex = suggesting ? Math.min(selected, suggestions.length - 1) : -1;

  const closeDrawer = useCallback(() => setShowEmotes(false), []);
  useClickOutside(drawer, closeDrawer);

  // Re-reads the word at the caret; a caret or value it has already seen keeps the current suggestion state.
  const readSelection = (field) => {
    const { value, selectionStart: start, selectionEnd: end } = field;
    const key = selectionKey(value, start, end);
    if (key === lastSelection.current) return;
    lastSelection.current = key;
    const match = start === end ? TRIGGER.exec(value.slice(0, start)) : null;
    if (!match || (match[1] === ":" && !match[2])) {
      setQuery(null);
      return;
    }
    setQuery({ trigger: match[1], text: match[2], start: start - match[2].length - 1, end: start });
    setSelected(0);
  };

  // Programmatic edits: a recalled message, a completion or an inserted emote. Returns false over the length limit.
  const replaceDraft = (value, caret) => {
    if (countCodePoints(value) > MAX_LENGTH) {
      setError(TOO_LONG);
      return false;
    }
    lastSelection.current = selectionKey(value, caret, caret);
    setQuery(null);
    setError(null);
    const field = textarea.current;
    if (field?.value === value) field.setSelectionRange(caret, caret);
    else pendingCaret.current = { value, caret };
    saveDraft(value);
    return true;
  };

  const submit = async (event) => {
    event.preventDefault();
    const store = useChatStore.getState();
    if (
      !accountId ||
      store.twitchStatus?.account?.id !== accountId ||
      sending.current ||
      (!edit && store.draftMessages.get(id) !== draft) ||
      missingParent ||
      tooLong ||
      !draft.trim()
    )
      return;

    if (edit && !store.messages[id]?.some((row) => row.id === edit.id && row.state === "failed")) {
      setError("This failed message is no longer available. Copy your changes before closing the editor.");
      return;
    }
    if (edit && draft.trim() === edit.content.trim()) {
      setError("Change the message before sending it again.");
      return;
    }

    sending.current = true;
    setPending(true);
    setError(null);
    let sameSession = true;
    const original = edit?.content ?? draft;
    let unchanged = !edit || (sameReply && store.draftMessages.get(id) === original);
    const unsubscribe = useChatStore.subscribe((state, previous) => {
      sameSession &&=
        state.twitchStatus?.account?.id === accountId &&
        (state.chatrooms === previous.chatrooms || state.chatrooms.some((room) => room.id === id));
      unchanged &&= state.draftMessages.get(id) === original;
    });

    try {
      const result = edit
        ? await store.sendTwitch(id, draft, reply, edit.id)
        : await store.sendTwitch(id, draft, reply);
      if (!sameSession) return;
      if (result.ok) {
        const history = historyFor(id);
        if (history.sent[history.sent.length - 1] !== draft) {
          history.sent.push(draft);
          if (history.sent.length > HISTORY_LIMIT) history.sent.shift();
        }
        history.index = undefined;
        history.stash = "";
        if (mounted.current && reply && (!edit || unchanged)) onClearReply();
        if (unchanged) store.clearDraftMessage(id);
        if (mounted.current && edit) onFinishEdit();
      } else if (mounted.current && edit && !useChatStore.getState().messages[id]?.some((row) => row.id === edit.id)) {
        // The replacement now has its own recovery action (or is uncertain and must not be retried).
        onFinishEdit();
      } else if (mounted.current) {
        setError(twitchSendFailureText(result));
      }
    } catch {
      if (mounted.current && sameSession) setError(twitchSendFailureText(null));
    } finally {
      unsubscribe();
      sending.current = false;
      if (mounted.current) setPending(false);
    }
  };

  const insertEmote = (name) => {
    const field = textarea.current;
    if (!field) return;
    const { selectionStart, selectionEnd } = field;
    const before = draft.slice(0, selectionStart);
    const after = draft.slice(selectionEnd);
    const insert = `${before && !/\s$/.test(before) ? " " : ""}${name}${!after || !/^\s/.test(after) ? " " : ""}`;
    if (!replaceDraft(before + insert + after, selectionStart + insert.length)) return;
    setShowEmotes(false);
    field.focus();
  };

  const pickSuggestion = (item) => {
    if (!query) return;
    const word = query.trigger === ":" ? item.name : `@${item.username}`;
    const before = draft.slice(0, query.start);
    const after = draft.slice(query.end);
    const insert = `${word}${/^\s/.test(after) ? "" : " "}`;
    replaceDraft(before + insert + after, before.length + insert.length);
  };

  // Tab completes the word before the caret from the room's emote names; repeating it cycles while the draft is
  // still the last completion, Shift+Tab backwards. Returns whether it handled the key.
  const completeTab = (field, backwards) => {
    const caret = field.selectionStart;
    if (caret !== field.selectionEnd) return false;
    let cycle = tabCycle.current;
    if (!cycle || cycle.value !== draft || cycle.caret !== caret) {
      const word = /\S+$/.exec(draft.slice(0, caret))?.[0];
      const after = draft.slice(caret);
      if (!word || /^\S/.test(after)) return false;
      const lower = word.toLowerCase();
      const matches = emoteNames.filter((name) => name.toLowerCase().startsWith(lower));
      if (!matches.length) return false;
      cycle = { before: draft.slice(0, caret - word.length), after, matches, index: -1 };
    }
    const count = cycle.matches.length;
    const index = cycle.index === -1 ? (backwards ? count - 1 : 0) : (cycle.index + (backwards ? -1 : 1) + count) % count;
    const insert = `${cycle.matches[index]}${/^\s/.test(cycle.after) ? "" : " "}`;
    const value = cycle.before + insert + cycle.after;
    const nextCaret = cycle.before.length + insert.length;
    if (!replaceDraft(value, nextCaret)) return true;
    tabCycle.current = { ...cycle, index, value, caret: nextCaret };
    return true;
  };

  // ArrowUp on the first line steps back through sent messages; ArrowDown on the last line steps forward and past
  // the newest restores the draft browsing replaced.
  const recall = (field, key) => {
    const caret = field.selectionStart;
    if (caret !== field.selectionEnd) return false;
    const history = sentHistory.get(id);
    if (!history?.sent.length) return false;
    if (key === "ArrowUp") {
      if (draft.slice(0, caret).includes("\n")) return false;
      if (history.index === undefined) {
        history.stash = draft;
        history.index = history.sent.length;
      }
      if (history.index === 0) return true;
      history.index--;
    } else {
      if (history.index === undefined || draft.slice(caret).includes("\n")) return false;
      history.index++;
    }
    let value;
    if (history.index >= history.sent.length) {
      value = history.stash;
      history.index = undefined;
      history.stash = "";
    } else value = history.sent[history.index];
    tabCycle.current = null;
    replaceDraft(value, value.length);
    return true;
  };

  const onKeyDown = (event) => {
    if (event.nativeEvent.isComposing) return;
    const field = event.currentTarget;
    const plain = !event.altKey && !event.ctrlKey && !event.metaKey;

    if (suggesting && plain) {
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        const step = event.key === "ArrowUp" ? -1 : 1;
        setSelected((selectedIndex + step + suggestions.length) % suggestions.length);
        return;
      }
      if ((event.key === "Enter" && !event.shiftKey) || (event.key === "Tab" && !event.shiftKey)) {
        event.preventDefault();
        pickSuggestion(suggestions[selectedIndex]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setQuery(null);
        return;
      }
    }

    if (event.key === "Tab" && plain) {
      if (completeTab(field, event.shiftKey)) event.preventDefault();
      return;
    }

    if ((event.key === "ArrowUp" || event.key === "ArrowDown") && plain && !event.shiftKey) {
      if (recall(field, event.key)) event.preventDefault();
      return;
    }

    if (event.key === "Enter" && !event.shiftKey) submit(event);
  };

  const placeholder = accountId
    ? defaultPlaceholder
    : configured === false
      ? "Twitch sign-in is unavailable"
      : "Sign in to Twitch in Settings to chat";

  return (
    <form className={clsx("chatInputWrapper", "twitchInput")} aria-busy={pending} onSubmit={submit}>
      <div className="chatInputInfoBar">
        {(edit || reply) && (
          <div className="replyInputContainer show">
            <div className="replyInputBoxHead">
              <span>
                {edit ? "Editing message" : "Replying"}
                {reply && <> to <b>@{reply.sender.username}</b></>}
              </span>
              <IconButton
                kind="ghost"
                size="sm"
                label={edit ? "Cancel edit" : "Cancel reply"}
                disabled={Boolean(edit && pending)}
                align="top-end"
                className="replyInputCloseButton"
                onClick={edit ? onFinishEdit : onClearReply}>
                <XIcon size={16} weight="bold" aria-hidden="true" />
              </IconButton>
            </div>
            {reply && (
              <div className="replyInputBoxContent">
                <span>{reply.content}</span>
              </div>
            )}
          </div>
        )}
        {(error || missingParent) && (
          <div className="chatInfoBar twitchInputError" role="alert">
            <span>{missingParent ? twitchSendFailureText({ reason: "reply_unavailable" }) : error}</span>
          </div>
        )}
      </div>
      <div className={clsx("chatInputContainer", pending && "pending")}>
        {leading}
        {suggesting && (
          <Suggestions
            listId={listId}
            trigger={query.trigger}
            items={suggestions}
            selected={selectedIndex}
            onPick={pickSuggestion}
            onHover={setSelected}
          />
        )}
        <div className="chatInputBox">
          <textarea
            ref={textarea}
            className="chatInput twitchInputField"
            aria-label="Twitch message"
            aria-controls={suggesting ? listId : undefined}
            aria-activedescendant={suggesting ? `${listId}-${selectedIndex}` : undefined}
            title={SHARED_CHAT_NOTICE}
            placeholder={placeholder}
            autoFocus={Boolean(autoFocus && accountId)}
            disabled={!accountId || Boolean(edit && pending)}
            enterKeyHint="send"
            rows={1}
            spellCheck={false}
            value={draft}
            onFocus={() => setWantEmotes(true)}
            onChange={(event) => {
              stopBrowsing(id);
              tabCycle.current = null;
              saveDraft(event.target.value);
              setError(null);
              readSelection(event.target);
            }}
            onSelect={(event) => readSelection(event.currentTarget)}
            onBlur={() => setQuery(null)}
            onKeyDown={onKeyDown}
          />
        </div>
        <div className="chatInputActions">
          {chatSettings && <ChatModeIndicator modes={getTwitchChatModes(chatSettings)} />}
          {draftLength >= COUNTER_FROM && (
            <span
              className={clsx("chatInputCounter", tooLong && "over")}
              aria-label={`${draftLength} of ${MAX_LENGTH} characters`}>
              {draftLength}/{MAX_LENGTH}
            </span>
          )}
          <div className="emoteDialogs" ref={drawer}>
            <div className="chatEmoteBtns">
              <IconButton
                kind="ghost"
                size="sm"
                label="Emotes"
                align="top-end"
                className="emoteBtn"
                isSelected={showEmotes}
                aria-expanded={showEmotes}
                disabled={!accountId}
                onClick={() => {
                  if (!showEmotes) {
                    setWantEmotes(true);
                    // Opening the drawer again retries a failed load.
                    void loadEmotes(id);
                  }
                  setShowEmotes(!showEmotes);
                }}>
                <SmileyIcon size={24} aria-hidden="true" />
              </IconButton>
            </div>
            {showEmotes && accountId && (
              <EmoteDrawer
                native={nativeList ?? EMPTY}
                loading={!nativeList && !emoteError}
                failed={emoteError}
                stvSets={stvSets}
                onPick={insertEmote}
                onClose={() => {
                  setShowEmotes(false);
                  textarea.current?.focus();
                }}
              />
            )}
          </div>
        </div>
        {showSend && (
          // A submit button runs the form's own submit handler, so it shares every guard with the Enter key.
          // `showSend` names the themed button style: "swiss" or "console".
          <button
            type="submit"
            className={`${showSend}Send`}
            aria-label={edit ? "Send correction" : "Send message"}
            title={edit ? "Send correction" : "Send message"}
            disabled={!accountId}
            onMouseDown={(event) => event.preventDefault()}>
            {showSend === "console" ? "SEND" : <ArrowElbowDownLeftIcon size={40} aria-hidden="true" />}
          </button>
        )}
      </div>
    </form>
  );
}
