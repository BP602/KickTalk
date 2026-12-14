import "@assets/styles/components/Navbar.scss";
import { findLinkedChannels, findOpenCounterpart, resolveChannel } from "@utils/services/seventv/linkedChannels.js";
import clsx from "clsx";
import { Button, IconButton, TextInput } from "@carbon/react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { BrowserIcon, BrowsersIcon, XIcon } from "@phosphor-icons/react";
import useChatStore from "../providers/ChatProvider";
import useClickOutside from "../utils/useClickOutside";

const platformNames = { kick: "Kick", twitch: "Twitch" };
const emptyDraft = { kick: null, twitch: null, combined: true };
const chatLayouts = [
  { id: "combined", name: "Combined", description: "One tab", icon: BrowserIcon, combined: true },
  { id: "separate", name: "Separate", description: "Two tabs", icon: BrowsersIcon, combined: false },
];
const otherPlatform = (platform) => platform === "kick" ? "twitch" : "kick";
const channelHandle = (platform, channel) => platform === "kick" ? channel.slug || channel.user.username : channel.login;
const currentTwitchAccount = () => useChatStore.getState().twitchStatus?.account?.id;
const hasPartner = (id) => (useChatStore.getState().pairs ?? []).some((pair) => pair.kickId === id || pair.twitchId === id);
// Open rooms of `platform` with no Kick/Twitch partner yet: the only ones an added channel may merge into.
const unpairedRooms = (platform) =>
  (useChatStore.getState().chatrooms ?? []).filter(
    (room) => (room.platform === "twitch" ? "twitch" : "kick") === platform && !hasPartner(room.id),
  );

const parseChannel = (platform, text = "") => {
  let handle = text.trim().replace(/^@/, "");
  if (handle.includes("/") || handle.includes(".")) {
    try {
      const url = new URL(handle.includes("://") ? handle : `https://${handle}`);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
      const host = url.hostname.replace(/^(www|m)\./, "");
      if (host === "kick.com") platform = "kick";
      else if (host === "twitch.tv") platform = "twitch";
      else return null;
      const channelPath = url.pathname.match(/^\/([^/]+)\/?$/) || url.pathname.match(/^\/popout\/([^/]+)\/chat\/?$/);
      if (!channelPath) return null;
      handle = decodeURIComponent(channelPath[1]);
    } catch {
      return null;
    }
  }
  const valid = platform === "kick" ? /^[a-z0-9_-]+$/i : /^[a-z0-9_]+$/i;
  return valid.test(handle) ? { platform, handle: handle.toLowerCase() } : null;
};

const linkedField = (platform, channel) => ({ text: channelHandle(platform, channel), channel, linked: true });

// Ordinary typing is debounced; pastes and complete channel URLs start immediately.
const TYPING_DEBOUNCE_MS = 150;

const AddChatroomForm = ({ draft, setDraft, close, onChatroomAdded }) => {
  const addRooms = useChatStore((state) => state.addRooms);
  const setPair = useChatStore((state) => state.setPair);
  const twitchAccount = useChatStore((state) => state.twitchStatus?.account?.id);
  const [discovery, setDiscovery] = useState(null);
  const [isConnecting, setIsConnecting] = useState(false);
  const [error, setError] = useState(null);
  const kickRef = useRef(null);
  const twitchRef = useRef(null);
  const mounted = useRef(false);
  const submitting = useRef(false);
  const pasted = useRef(null);
  const lookups = useRef({});

  const lookup = useCallback((platform, handle, account) => {
    const cached = lookups.current[platform];
    if (cached?.handle === handle && cached.account === account) return cached.promise;
    const promise = resolveChannel(platform, handle).catch(() => null).then((channel) => {
      if (!channel && lookups.current[platform]?.promise === promise) delete lookups.current[platform];
      return channel;
    });
    lookups.current[platform] = { handle, account, promise };
    return promise;
  }, []);

  useLayoutEffect(() => {
    mounted.current = true;
    kickRef.current?.focus();
    return () => { mounted.current = false; };
  }, []);

  // Untouched (null) differs from explicitly cleared: discovery must respect a blank override.
  const kickInput = parseChannel("kick", draft.kick?.text);
  const twitchInput = parseChannel("twitch", draft.twitch?.text);
  const source = !twitchAccount ? null : draft.twitch === null && kickInput?.platform === "kick" ? "kick"
    : draft.kick === null && twitchInput?.platform === "twitch" ? "twitch" : null;
  const sourceField = source && draft[source];
  const sourceHandle = source && (source === "kick" ? kickInput.handle : twitchInput.handle);
  const counterpart = source && otherPlatform(source);
  const activeDiscovery = source && discovery?.field === sourceField && discovery.account === twitchAccount ? discovery : null;
  const linked = activeDiscovery?.linked;
  const suggested = linked?.length === 1 ? linkedField(counterpart, linked[0]) : null;
  const kickField = counterpart === "kick" && suggested ? suggested : draft.kick;
  const twitchField = counterpart === "twitch" && suggested ? suggested : draft.twitch;
  const sameName = activeDiscovery?.channel && linked?.length === 0
    ? source === "kick" ? activeDiscovery.channel.user.username : activeDiscovery.channel.login
    : null;

  useEffect(() => {
    if (!source || activeDiscovery || isConnecting) return;
    // Aborting only cancels this effect's 7TV discovery; the source lookup is shared with submit via `lookup`.
    const controller = new AbortController();
    const { signal } = controller;
    const inactive = () => signal.aborted || submitting.current || currentTwitchAccount() !== twitchAccount;
    const run = async () => {
      if (inactive()) return;
      const channel = await lookup(source, sourceHandle, source === "twitch" ? twitchAccount : undefined);
      if (inactive()) return;
      const linked = channel ? await findLinkedChannels(source, channel, signal) : [];
      if (!inactive()) setDiscovery({ field: sourceField, account: twitchAccount, channel, linked });
    };
    let timer = null;
    if (sourceField.immediate) run();
    else timer = setTimeout(run, TYPING_DEBOUNCE_MS);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [source, sourceField, sourceHandle, twitchAccount, lookup, activeDiscovery, isConnecting]);

  const editField = (platform, text) => {
    const parsed = parseChannel(platform, text);
    // A URL typed one character at a time can parse successfully at every prefix.
    const immediate = pasted.current === platform ||
      (parsed !== null && /[/.]/.test(text) && !draft[platform]?.text);
    pasted.current = null;
    setError(null);
    if (parsed && parsed.platform !== platform) {
      const target = parsed.platform;
      const targetField = target === "kick" ? kickField : twitchField;
      if ((target !== "twitch" || twitchAccount) && !targetField?.text.trim()) {
        setDraft({ ...draft, [platform]: null, [target]: { text: parsed.handle, immediate } });
        (target === "kick" ? kickRef : twitchRef).current?.focus();
        return;
      }
    }
    setDraft({ ...draft, [platform]: { text, immediate } });
  };

  const chooseCounterpart = (field) => {
    setError(null);
    setDraft({ ...draft, [counterpart]: field });
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (submitting.current) return;

    const kickText = kickField?.text.trim();
    const twitchText = twitchField?.text.trim();
    if (!kickText && !twitchText) return;

    const kick = parseChannel("kick", kickText);
    const twitch = parseChannel("twitch", twitchText);
    if (!currentTwitchAccount() && (twitchText || kick?.platform === "twitch")) {
      setError("Sign in to Twitch in Settings → Accounts to add a Twitch channel.");
      return;
    }
    if (kickText && kick?.platform !== "kick") {
      setError("Enter a Kick channel name or link in the Kick field.");
      return;
    }
    if (twitchText && twitch?.platform !== "twitch") {
      setError("Enter a Twitch channel name or link in the Twitch field.");
      return;
    }

    submitting.current = true;
    setIsConnecting(true);
    setError(null);
    try {
      const [resolvedKick, resolvedTwitch] = await Promise.all([
        kick && (kickField.channel || lookup("kick", kick.handle)),
        twitch && (twitchField.channel || lookup("twitch", twitch.handle, twitchAccount)),
      ]);
      if (!mounted.current) return;
      if ((kick && !resolvedKick) || (twitch && !resolvedTwitch)) {
        setError(`Could not find the ${kick && !resolvedKick ? "Kick" : "Twitch"} channel. Check the name and try again.`);
        return;
      }
      // One channel entered and the other field left untouched (not cleared): when its 7TV-linked counterpart is
      // already open on its own, merge the new channel into that tab.
      // A channel that is already open with a partner keeps it.
      const single = kick && !twitch ? "kick" : twitch && !kick ? "twitch" : null;
      const resolved = single === "kick" ? resolvedKick : resolvedTwitch;
      const ownId = single === "kick" ? Number(resolvedKick.chatroom?.id) : single && `twitch:${resolvedTwitch.id}`;
      const open =
        single && draft[otherPlatform(single)] === null && !hasPartner(ownId)
          ? await findOpenCounterpart(single, resolved, unpairedRooms(otherPlatform(single)))
          : null;
      if (!mounted.current) return;
      if (twitch && currentTwitchAccount() !== twitchAccount) {
        setError("The Twitch account changed. Review the channels and try again.");
        return;
      }
      const result = addRooms({ kick: resolvedKick, twitch: resolvedTwitch, combined: Boolean(kick && twitch && draft.combined) });
      if (result?.error || result?.id == null) {
        setError(result?.message || "Could not add the chatroom. Try again.");
        return;
      }
      let roomId = result.id;
      // The room may have closed or gained a partner while the 7TV lookup was pending.
      if (
        open &&
        !hasPartner(result.id) &&
        !hasPartner(open.id) &&
        useChatStore.getState().chatrooms.some((room) => room.id === open.id)
      ) {
        const kickId = single === "kick" ? result.id : open.id;
        setPair(kickId, single === "twitch" ? result.id : open.id, true);
        roomId = kickId;
      }
      setDraft(emptyDraft);
      close();
      onChatroomAdded(roomId);
    } finally {
      submitting.current = false;
      if (mounted.current) setIsConnecting(false);
    }
  };

  const showTwitch = twitchAccount || twitchField?.text;
  let matchState = "idle";
  let matchText = kickInput || twitchInput ? "Manual entry" : "Enter either channel to check for a link";
  if (kickField?.linked || twitchField?.linked) {
    matchState = "available";
    matchText = "Online · Linked channel found";
  } else if (source) {
    const name = platformNames[counterpart];
    if (!activeDiscovery) {
      matchState = isConnecting ? "idle" : "checking";
      matchText = isConnecting ? "Lookup paused while adding" : `Looking for a linked ${name} channel…`;
    } else if (!activeDiscovery.channel) {
      matchText = `Could not look up the ${platformNames[source]} channel`;
    } else if (linked === null) {
      matchState = "unavailable";
      matchText = "Unavailable · Enter the other channel manually";
    } else {
      matchState = "available";
      matchText = linked.length ? `Online · Multiple ${name} matches` : `Online · No verified ${name} match`;
    }
  }

  // Put any choices under the channel field they fill.
  const counterpartNotes = (platform) => platform === counterpart && (
    <>
      {linked?.length > 1 && (
        <label className="navbarPairChoice">
          Choose a linked {platformNames[counterpart]} channel
          <select value="" disabled={isConnecting} onChange={(event) => {
            const channel = linked.find((entry) => channelHandle(counterpart, entry) === event.target.value);
            if (channel) chooseCounterpart(linkedField(counterpart, channel));
          }}>
            <option value="" disabled>Linked via 7TV</option>
            {linked.map((channel) => {
              const handle = channelHandle(counterpart, channel);
              return <option key={handle} value={handle}>{handle}</option>;
            })}
          </select>
        </label>
      )}
      {sameName && parseChannel(counterpart, sameName) && (
        <Button kind="ghost" size="sm" type="button" disabled={isConnecting} onClick={() => chooseCounterpart({ text: sameName })}>
          Use the same name on {platformNames[counterpart]}
        </Button>
      )}
    </>
  );
  return (
    <form onSubmit={handleSubmit} className="navbarAddForm">
      <TextInput
        id="navbar-streamer-name"
        labelText={showTwitch ? "Kick channel" : "Enter streamer name..."}
        hideLabel={!showTwitch}
        size="sm"
        ref={kickRef}
        placeholder="Enter streamer name..."
        value={kickField?.text ?? ""}
        onPaste={() => { pasted.current = "kick"; }}
        onChange={(event) => editField("kick", event.target.value)}
        disabled={isConnecting}
      />
      {counterpartNotes("kick")}
      {showTwitch && (
        <TextInput
          id="navbar-twitch-name"
          labelText="Twitch channel"
          size="sm"
          ref={twitchRef}
          placeholder="Enter Twitch channel..."
          value={twitchField?.text ?? ""}
          onPaste={() => { pasted.current = "twitch"; }}
          onChange={(event) => editField("twitch", event.target.value)}
          disabled={isConnecting}
        />
      )}
      {counterpartNotes("twitch")}
      {twitchAccount && (
        <p className="navbarMatchStatus" role="status" data-state={matchState}>
          <span className="navbarMatchDot" aria-hidden="true" />
          <strong>7TV matching</strong>{" "}
          <span>{matchText}</span>
        </p>
      )}
      {kickField?.text.trim() && twitchField?.text.trim() && (
        <fieldset className="navbarPairLayout" disabled={isConnecting}>
          <legend>Chat layout</legend>
          {chatLayouts.map(({ id, name, description, icon: Icon, combined }) => (
            <label key={id}>
              <input
                type="radio"
                className="cds--visually-hidden"
                name="chat-layout"
                checked={draft.combined === combined}
                onChange={() => setDraft({ ...draft, combined })}
                aria-labelledby={`chat-layout-${id}`}
                aria-describedby={`chat-layout-${id}-description`}
              />
              <Icon size={18} aria-hidden="true" />
              <span>
                <strong id={`chat-layout-${id}`}>{name}</strong>
                <span id={`chat-layout-${id}-description`}>{description}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {error && <div className="navbarAddError" role="alert">{error}</div>}
      <Button className="navbarAddChatroomBtn navbarDialogBtn" kind="primary" size="sm" type="submit" disabled={isConnecting}>
        {isConnecting ? "Connecting..." : "Add Chatroom"}
      </Button>
    </form>
  );
};

// Opened from the title-bar "+" button or Ctrl/Cmd+T (or J); Escape and outside clicks close it.
const AddChatroomDialog = ({ open, onOpenChange, onChatroomAdded }) => {
  const [draft, setDraft] = useState(emptyDraft);
  const dialogRef = useRef(null);
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  useClickOutside(dialogRef, close);

  useEffect(() => {
    const handleKeyDown = (event) => {
      if ((event.ctrlKey || event.metaKey) && (event.key.toLowerCase() === "t" || event.key.toLowerCase() === "j")) {
        event.preventDefault();
        onOpenChange(true);
      }
      if (event.key === "Escape") close();
    };

    // Close the dialog even when an open control tooltip handles Escape.
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [close, onOpenChange]);

  return (
    <div className={clsx("navbarDialog", open && "open")}>
      {open && (
        <div className="navbarDialogBody" ref={dialogRef} role="dialog" aria-labelledby="navbar-add-chatroom-heading">
          <div className="navbarDialogOptions">
            <div className="navbarAddChatroomDialogHeadInfo">
              <h2 id="navbar-add-chatroom-heading">Add Chatroom</h2>
              <p>Enter a channel name to add a new chatroom</p>
            </div>
            <IconButton
              className="navbarDialogClose"
              kind="ghost"
              size="sm"
              label="Close Add Chatroom"
              align="bottom-end"
              onClick={close}
            >
              <XIcon weight="bold" size={16} aria-hidden="true" />
            </IconButton>
          </div>
          <AddChatroomForm draft={draft} setDraft={setDraft} close={close} onChatroomAdded={onChatroomAdded} />
        </div>
      )}
      <div className="dialogBackgroundOverlay" />
    </div>
  );
};

export default AddChatroomDialog;
