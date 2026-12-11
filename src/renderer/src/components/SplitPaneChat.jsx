import "@assets/styles/components/SplitPaneChat.scss";
import { IconButton } from "@carbon/react";
import { XIcon } from "@phosphor-icons/react";
import Chat from "./Chat";
import { splitComposerId } from "./Chat/composerIdentity";
import useChatStore from "../providers/ChatProvider";

const SplitPaneChat = ({ chatroomId, kickUsername, kickId, settings, updateSettings, onClose }) => {
  const chatroom = useChatStore((state) => state.chatrooms.find((room) => room.id === chatroomId));

  if (!chatroom) {
    return (
      <div className="splitPaneChat">
        <div className="splitPaneChatHeader">
          <span className="splitPaneChatTitle">Chatroom not found</span>
          <IconButton kind="ghost" size="sm" label="Close split pane" align="bottom-end" className="splitPaneChatClose" onClick={onClose}>
            <XIcon size={16} aria-hidden="true" />
          </IconButton>
        </div>
        <div className="splitPaneChatContent">
          <div className="splitPaneChatEmpty">
            <p>This chatroom is no longer available.</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="splitPaneChat">
      <div className="splitPaneChatContent">
        <Chat
          chatroomId={chatroomId}
          composerId={splitComposerId(chatroomId)}
          kickUsername={kickUsername}
          kickId={kickId}
          settings={settings}
          updateSettings={updateSettings}
          showCloseButton={true}
          onClose={onClose}
        />
      </div>
    </div>
  );
};

export default SplitPaneChat;