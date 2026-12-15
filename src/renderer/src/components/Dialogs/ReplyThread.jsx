import { useEffect, useRef, useState } from "react";
import Message from "../Messages/Message";
import { createKickTalkBadgeMap, getKickTalkBadgesForUsername, userKickTalkBadges } from "@utils/kickTalkBadges";
import { IconButton } from "@carbon/react";
import { XIcon } from "@phosphor-icons/react";
import { MessageParser } from "../../utils/MessageParser";
import ChatInput from "../Chat/Input";
import TwitchReplyThread from "./TwitchReplyThread";
import { useSettings } from "../../providers/SettingsProvider";

const kickTalkBadgeMap = createKickTalkBadgeMap(userKickTalkBadges);

const ReplyThreadMessages = ({ messages, dialogData }) => {
  return (
    <div className="replyThreadMessages">
      {messages?.map((message, i) => {
        return (
          <Message
            key={`${message.id}-${i}`}
            message={message}
            chatroomId={dialogData?.chatroomId}
            subscriberBadges={dialogData?.subscriberBadges}
            sevenTVEmotes={dialogData?.sevenTVEmotes}
            kickTalkBadges={getKickTalkBadgesForUsername(kickTalkBadgeMap, message?.sender?.username)}
            userChatroomInfo={dialogData?.userChatroomInfo}
            chatroomName={dialogData?.chatroomName}
            username={dialogData?.username}
            settings={dialogData?.settings}
            type="replyThread"
          />
        );
      })}
    </div>
  );
};

const ReplyThread = () => {
  const { settings: appSettings } = useSettings();
  // A Twitch thread is the data main sent for its session; it replaces the Kick thread, and the other way around.
  const [twitch, setTwitch] = useState(null);
  const [dialogData, setDialogData] = useState(null);
  const [replyThreadMessages, setReplyThreadMessages] = useState([]);
  const [originalMessage, setOriginalMessage] = useState(null);
  const replyThreadRef = useRef(null);

  useEffect(() => {
    const loadData = async (data) => {
      if (data?.platform === "twitch") {
        setTwitch(data);
        setDialogData(null);
        setReplyThreadMessages([]);
        setOriginalMessage(null);
        return;
      }
      setTwitch(null);
      const {
        chatroomId,
        messages,
        originalMessageId,
        userChatroomInfo,
        chatroomName,
        username,
        settings,
        sevenTVEmotes,
        subscriberBadges,
      } = data;
      setDialogData({
        chatroomId,
        originalMessageId,
        userChatroomInfo,
        chatroomName,
        username,
        settings,
        sevenTVEmotes,
        subscriberBadges,
      });

      setReplyThreadMessages(messages);

      const originalMessage = messages?.[0]?.metadata;
      setOriginalMessage(originalMessage);

      if (!originalMessage) {
        return;
      }
    };

    const updateData = (data) => {
      setReplyThreadMessages(data?.messages);
    };

    // A Twitch thread is updated only through its own session, so a late update of an earlier one changes nothing.
    const updateTwitch = (update) =>
      setTwitch((current) =>
        current && current.sessionId === update?.sessionId ? { ...current, thread: update.thread } : current,
      );

    const dataCleanup = window.app.replyThreadDialog.onData(loadData);
    const updateCleanup = window.app.replyLogs.onUpdate(updateData);
    const twitchCleanup = window.app.replyThreadDialog.onTwitchUpdate(updateTwitch);

    return () => {
      dataCleanup();
      updateCleanup();
      twitchCleanup();
    };
  }, []);

  useEffect(() => {
    if (replyThreadRef.current) {
      replyThreadRef.current.scrollTop = replyThreadRef.current.scrollHeight;
    }
  }, [replyThreadMessages]);

  if (twitch) return <TwitchReplyThread key={twitch.sessionId} card={twitch} settings={appSettings} />;

  return (
    <>
      <div className="replyThreadWrapper">
        <div className="replyThreadHead">
          <p>Reply Thread</p>

          <IconButton
            kind="ghost"
            size="sm"
            label="Close"
            align="bottom-end"
            wrapperClasses="replyThreadCloseBtn"
            onClick={() => window.app.replyThreadDialog.close()}
          >
            <XIcon size={16} weight="bold" aria-hidden="true" />
          </IconButton>
        </div>

        <div className="replyThreadContent" ref={replyThreadRef}>
          {originalMessage?.original_message?.id && (
            <div className="replyThreadOriginalMessage">
              <span>
                <p>{originalMessage?.original_sender?.username} </p>
                <MessageParser message={originalMessage?.original_message} type="minified" />
              </span>
            </div>
          )}

          <ReplyThreadMessages messages={replyThreadMessages} dialogData={dialogData} />
        </div>

        <div className="replyThreadInput">
          {originalMessage?.original_message?.id && (
            <ChatInput
              chatroomId={dialogData?.chatroomId}
              isReplyThread={true}
              replyMessage={originalMessage}
              settings={dialogData?.settings}
            />
          )}
        </div>
      </div>
    </>
  );
};

export { ReplyThreadMessages };
export default ReplyThread;
