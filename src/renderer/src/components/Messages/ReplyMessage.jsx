import { MessageParser } from "../../utils/MessageParser";
import RegularMessage from "./RegularMessage";
import { ArrowBendUpRightIcon } from "@phosphor-icons/react";
import useChatStore from "../../providers/ChatProvider";
import { useShallow } from "zustand/shallow";
import { memo, useMemo } from "react";

const ReplyMessage = ({
  message,
  sevenTVEmotes,
  sevenTVSettings,
  subscriberBadges,
  kickTalkBadges,
  donatorBadges,
  handleOpenUserDialog,
  userStyle,
  chatroomId,
  chatroomName,
  userChatroomInfo,
  handleOpenReplyThread,
  username,
  settings,
  type,
  menuFeedback,
}) => {
  const chatStoreMessageThread = useChatStore(
    useShallow((state) =>
      state.messages[chatroomId]?.filter((m) => m?.metadata?.original_message?.id === message?.metadata?.original_message?.id),
    ),
  );

  return (
    <div className="chatMessageReply">
      <span className="chatMessageReplyText">
        <ArrowBendUpRightIcon className="chatMessageReplySymbol" size={16} aria-hidden="true" />
        <span className="chatMessageReplyTextSender">
          <button
            className="chatMessageReplyTextSenderUsername"
            onClick={(e) => handleOpenUserDialog(e, message?.metadata?.original_sender?.username.toLowerCase())}>
            @{message?.metadata?.original_sender?.username}
          </button>
        </span>
        <span
          className="chatMessageReplyTextContent"
          onClick={() => handleOpenReplyThread(chatStoreMessageThread)}
          title={message?.metadata?.original_message?.content}>
          <MessageParser
            type="reply"
            message={message?.metadata?.original_message}
            sevenTVEmotes={sevenTVEmotes}
            sevenTVSettings={sevenTVSettings}
            userChatroomInfo={userChatroomInfo}
            chatroomId={chatroomId}
            chatroomName={chatroomName}
            subscriberBadges={subscriberBadges}
          />
        </span>
      </span>

      <RegularMessage
        message={message}
        subscriberBadges={subscriberBadges}
        kickTalkBadges={kickTalkBadges}
        donatorBadges={donatorBadges}
        sevenTVEmotes={sevenTVEmotes}
        handleOpenUserDialog={handleOpenUserDialog}
        userStyle={userStyle}
        chatroomId={chatroomId}
        chatroomName={chatroomName}
        userChatroomInfo={userChatroomInfo}
        settings={settings}
        username={username}
        type={type}
        menuFeedback={menuFeedback}
      />
    </div>
  );
};

export default ReplyMessage;
