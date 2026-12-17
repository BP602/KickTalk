import { memo } from "react";
import { IconButton } from "@carbon/react";
import { PushPinSlashIcon } from "@phosphor-icons/react";
import dayjs from "dayjs";
import relativeTime from "dayjs/plugin/relativeTime";
import { PinnedMessageFrame } from "./Pin";
import { TwitchFragments } from "../Messages/TwitchMessage";
import { useTwitchModeration } from "../../utils/useTwitchModeration";

dayjs.extend(relativeTime);

/** The message pinned in a Twitch room (`pin`, see `useTwitchPin`), with Unpin. `platformLabel` names Twitch in a combined room. */
const TwitchPin = memo(({ roomId, pin, open, platformLabel }) => {
  const { feedback, run } = useTwitchModeration(roomId, pin.sender.id, pin.messageId);
  const pending = feedback?.phase === "pending";

  return (
    <PinnedMessageFrame
      open={open}
      content={<TwitchFragments message={{ fragments: pin.fragments, content: pin.text }} tooltip={false} />}
      notice={
        feedback?.phase === "error" && (
          <span className="kickModerationFeedback" role="alert">
            {feedback.text}
          </span>
        )
      }
      actions={
        <IconButton
          kind="ghost"
          className="chatMinorIconBtn"
          size="sm"
          label="Unpin Message"
          align="bottom-end"
          autoAlign
          disabled={pending}
          onClick={() => void run("unpin")}>
          <PushPinSlashIcon size={14} weight="fill" aria-hidden="true" />
        </IconButton>
      }
      footer={
        <>
          <div className="pinnedMessageFooterContent">
            <span>Sent by</span>
            <span>{pin.sender.displayName}</span>
          </div>
          {pin.pinnedBy && (
            <div className="pinnedMessageFooterContent">
              <span>Pinned by</span>
              <span>{pin.pinnedBy.displayName}</span>
              {pin.startsAt && <span>at {dayjs(pin.startsAt).format("h:mm A")}</span>}
            </div>
          )}
          {pin.endsAt && <span>{`Pin expires ${dayjs(pin.endsAt).fromNow()}`}</span>}
          {platformLabel && <span>{platformLabel}</span>}
        </>
      }
    />
  );
});

export default TwitchPin;
