import "@assets/styles/components/SplitPaneChat.scss";
import Chat from "./Chat";
import { splitComposerId } from "./Chat/composerIdentity";

// Split panes only hold rooms that exist: removing a room or restoring saved splits drops missing ones.
const SplitPaneChat = ({ chatroomId, kickUsername, kickId, settings, updateSettings, onClose, onChangeRoom }) => {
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
          onChangeRoom={onChangeRoom}
        />
      </div>
    </div>
  );
};

export default SplitPaneChat;