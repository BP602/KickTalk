import "../../assets/styles/components/Chat/Input.scss";
import "../../assets/styles/components/Chat/TwitchInput.scss";
import "../../assets/styles/dialogs/TwitchReplyThread.scss";
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { IconButton } from "@carbon/react";
import { XIcon } from "@phosphor-icons/react";
import TwitchMessage from "../Messages/TwitchMessage";
import { TooltipProvider } from "../Shared/Tooltip";

const MAX_LENGTH = 500;
// The counter only appears once the limit is near, as in the chat composer.
const COUNTER_FROM = 450;
const SEND_FAILED = "Twitch could not send your message.";
const UNCERTAIN = "Twitch delivery is uncertain. Check chat before sending again.";
const FAILURES = {
  reply_unavailable: "That message can no longer be replied to.",
  account_changed: "Your Twitch account changed. Reopen the thread from chat to reply.",
  unauthenticated: "Sign in to Twitch in Settings to chat.",
  closed: "This thread is no longer connected to chat. Reopen it from chat to reply.",
  busy: "Your previous reply is still sending.",
  too_long: "Twitch limits messages to 500 characters.",
};

// Twitch counts Unicode code points; a string's length counts UTF-16 code units.
const countCodePoints = (text) => {
  let length = 0;
  for (let i = 0; i < text.length; i++) {
    length++;
    if (text.codePointAt(i) > 0xffff) i++;
  }
  return length;
};

const failureText = (result) => {
  if (result?.uncertain) return UNCERTAIN;
  return FAILURES[result?.reason] || result?.reason || SEND_FAILED;
};

/**
 * What the thread's original message shows: the retained chat row, or, once it has aged out of the chat or been
 * removed, only what its replies quote of it.
 */
function ThreadOriginal({ root, rowProps }) {
  if (root?.row) return <TwitchMessage key={root.row.id} message={root.row} {...rowProps} />;
  const snapshot = root?.snapshot;
  if (!snapshot) {
    return (
      <span className="twitchReplyThreadSnapshot">
        <em>Original message unavailable</em>
      </span>
    );
  }
  return (
    <span className="twitchReplyThreadSnapshot">
      {snapshot.name && <p>{snapshot.name} </p>}
      {snapshot.deleted ? <em>Original message deleted</em> : snapshot.body}
    </span>
  );
}

/**
 * The Twitch reply thread in the reply thread window: the retained rows of one thread as the main window holds
 * them, and a composer whose replies go out through the main window's own Twitch send. `card` is what the main
 * window opened the thread with and keeps current (`sessionId`, `room`, `badgeMap`, `emoteSets`, `thread`); it is
 * keyed by its session, so each opening starts with an empty draft.
 */
export default function TwitchReplyThread({ card, settings }) {
  const { thread, room, sessionId } = card;
  const { root, rows, target } = thread;
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);
  const listRef = useRef(null);
  const sending = useRef(false);
  const mounted = useRef(true);
  const latestDraft = useRef("");
  const detached = useMemo(() => ({ emoteSets: card.emoteSets, userStyle: null }), [card.emoteSets]);
  const rowProps = useMemo(
    () => ({ type: "dialog", detached, room, badges: card.badgeMap, settings }),
    [detached, room, card.badgeMap, settings],
  );
  const draftLength = countCodePoints(draft);
  const tooLong = draftLength > MAX_LENGTH;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [rows]);

  const edit = (value) => {
    latestDraft.current = value;
    setDraft(value);
  };

  const submit = async (event) => {
    event?.preventDefault();
    if (sending.current || !target || tooLong || !draft.trim()) return;

    const submitted = draft;
    sending.current = true;
    setPending(true);
    setError(null);
    try {
      const result = await window.app.replyThreadDialog.twitchSend(sessionId, submitted, target.id);
      if (!mounted.current) return;
      // A draft edited while the reply was in flight is the user's next message; only the one sent is cleared.
      if (result?.ok) {
        if (latestDraft.current === submitted) edit("");
      } else {
        setError(failureText(result));
      }
    } catch {
      if (mounted.current) setError(SEND_FAILED);
    } finally {
      sending.current = false;
      if (mounted.current) setPending(false);
    }
  };

  const onKeyDown = (event) => {
    if (event.nativeEvent.isComposing || event.key !== "Enter" || event.shiftKey) return;
    submit(event);
  };

  return (
    <TooltipProvider>
      <div className="replyThreadWrapper" data-platform="twitch">
        <div className="replyThreadHead">
          <p>Reply Thread</p>

          <IconButton
            kind="ghost"
            size="sm"
            label="Close"
            align="bottom-end"
            wrapperClasses="replyThreadCloseBtn"
            onClick={() => window.app.replyThreadDialog.close()}>
            <XIcon size={16} weight="bold" aria-hidden="true" />
          </IconButton>
        </div>

        <div className="replyThreadContent">
          <div className="replyThreadOriginalMessage">
            <ThreadOriginal root={root} rowProps={rowProps} />
          </div>

          <div className="replyThreadMessages" ref={listRef}>
            {rows.map((row) => (
              <TwitchMessage key={row.id} message={row} {...rowProps} />
            ))}
          </div>
        </div>

        <div className="replyThreadInput">
          <form className={clsx("chatInputWrapper", "twitchInput")} aria-busy={pending} onSubmit={submit}>
            <div className="chatInputInfoBar">
              {target ? (
                <div className="replyInputContainer show" data-reply-target={target.kind}>
                  <div className="replyInputBoxHead">
                    <span>
                      Replying to <b>@{target.name}</b>
                    </span>
                  </div>
                </div>
              ) : (
                <div className="chatInfoBar twitchReplyUnavailable" role="status">
                  <span>The original message is no longer available to reply to.</span>
                </div>
              )}
              {error && (
                <div className="chatInfoBar twitchInputError" role="alert">
                  <span>{error}</span>
                </div>
              )}
            </div>
            <div className={clsx("chatInputContainer", pending && "pending")}>
              <div className="chatInputBox">
                <textarea
                  className="chatInput twitchInputField"
                  aria-label="Twitch message"
                  placeholder={target ? "Send a reply..." : "Replying is unavailable"}
                  autoFocus={Boolean(target)}
                  disabled={!target}
                  enterKeyHint="send"
                  rows={1}
                  spellCheck={false}
                  value={draft}
                  onChange={(event) => {
                    edit(event.target.value);
                    setError(null);
                  }}
                  onKeyDown={onKeyDown}
                />
              </div>
              <div className="chatInputActions">
                {draftLength >= COUNTER_FROM && (
                  <span
                    className={clsx("twitchInputCounter", tooLong && "over")}
                    aria-label={`${draftLength} of ${MAX_LENGTH} characters`}>
                    {draftLength}/{MAX_LENGTH}
                  </span>
                )}
              </div>
            </div>
          </form>
        </div>
      </div>
    </TooltipProvider>
  );
}
