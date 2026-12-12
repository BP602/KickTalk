import "@assets/styles/pages/ChatPage.scss";
import { useState, useEffect, useRef, Fragment } from "react";
import { useShallow } from "zustand/shallow";
import { useSettings } from "../providers/SettingsProvider";
import useChatStore, { MAX_SPLIT_PANE_COUNT } from "../providers/ChatProvider";
import Chat from "../components/Chat";
import { MAIN_COMPOSER_ID } from "../components/Chat/composerIdentity";
import Navbar from "../components/Navbar";
import { findChatroomId } from "../utils/liveNotifications";
import TitleBar from "../components/TitleBar";
import Mentions from "../components/Dialogs/Mentions";
import SplitPaneChat from "../components/SplitPaneChat";
import AddChatroomDialog from "../components/AddChatroomDialog";
import { PanelGroup, Panel, PanelResizeHandle } from "react-resizable-panels";
import { useStvPresenceTracking } from "../utils/stvChannelPresence";

// Telemetry helpers
const getRendererTracer = () =>
  (typeof window !== 'undefined' && (window.__KT_TRACER__ || window.__KT_TRACE_API__?.trace?.getTracer?.('kicktalk-renderer-chatpage'))) || null;

const startSpan = (name, attributes = {}) => {
  try {
    const tracer = getRendererTracer();
    if (!tracer || typeof tracer.startSpan !== 'function') return null;
    const span = tracer.startSpan(name);
    try {
      if (span && attributes && typeof attributes === 'object') {
        Object.entries(attributes).forEach(([k, v]) => {
          try { span.setAttribute(k, v); } catch {}
        });
      }
    } catch {}
    return span;
  } catch {
    return null;
  }
};

const endSpanOk = (span) => {
  try { span?.setStatus?.({ code: 0 }); } catch {}
  try { span?.end?.(); } catch {}
};

const endSpanError = (span, err) => {
  try { span?.setStatus?.({ code: 2, message: (err && (err.message || String(err))) || '' }); } catch {}
  try { span?.end?.(); } catch {}
};

const ChatPage = () => {
  const { settings, updateSettings } = useSettings();
  const setCurrentChatroom = useChatStore((state) => state.setCurrentChatroom);
  const splitPaneChatroomsRaw = useChatStore((state) => state.splitPaneChatrooms);
  const removeFromSplitPane = useChatStore((state) => state.removeFromSplitPane);
  // Collect who 7TV reports in every open channel from the start, for the chatters dialog.
  const stvChannelIds = useChatStore(
    useShallow((state) => state.chatrooms.map((room) => room.streamerData?.user_id).filter(Boolean)),
  );
  useStvPresenceTracking(stvChannelIds);

  const [activeChatroomId, setActiveChatroomId] = useState(null);
  const [addChatroomOpen, setAddChatroomOpen] = useState(false);
  const kickUsername = localStorage.getItem("kickUsername");
  const kickId = localStorage.getItem("kickId");
  
  // Instrumented chatroom switching with telemetry
  // Handle closing main panel when there are split panes
  const splitPaneChatrooms = splitPaneChatroomsRaw.slice(0, MAX_SPLIT_PANE_COUNT);

  useEffect(() => {
    if (splitPaneChatroomsRaw.length > MAX_SPLIT_PANE_COUNT) {
      splitPaneChatroomsRaw.slice(MAX_SPLIT_PANE_COUNT).forEach((chatroomId) => {
        removeFromSplitPane(chatroomId);
      });
    }
  }, [splitPaneChatroomsRaw, removeFromSplitPane]);

  const handleCloseMainPanel = () => {
    if (splitPaneChatrooms.length > 0) {
      // Make the first split pane the new main panel
      const newMainChatroomId = splitPaneChatrooms[0];
      removeFromSplitPane(newMainChatroomId);
      handleChatroomSwitch(newMainChatroomId);
    }
  };

  const handleChatroomSwitch = (newChatroomId) => {
    const switchSpan = startSpan('chatroom.switch', {
      'chatroom.from': activeChatroomId || 'none',
      'chatroom.to': newChatroomId || 'none',
      'switch.type': newChatroomId === 'mentions' ? 'mentions' : 'chatroom'
    });
    
    const startTime = performance.now();
    
    try {
      // Calculate unread messages for current chatroom before switching
      if (activeChatroomId) {
        try {
          const currentChatroomMessages = document.querySelectorAll(`[data-chatroom-id="${activeChatroomId}"] .message:not(.read)`);
          switchSpan?.setAttribute?.('previous.unread_count', currentChatroomMessages?.length || 0);
        } catch {}
      }
      
      setActiveChatroomId(newChatroomId);
      
      const switchDuration = performance.now() - startTime;
      switchSpan?.setAttributes?.({
        'switch.duration_ms': switchDuration,
        'switch.success': true
      });
      
      // Record metrics via IPC
      window.app?.telemetry?.recordChatroomSwitch?.(
        activeChatroomId,
        newChatroomId,
        switchDuration
      );
      
      switchSpan?.addEvent?.('chatroom_switch_completed');
      endSpanOk(switchSpan);
      
    } catch (error) {
      console.error('Error switching chatrooms:', error);
      switchSpan?.addEvent?.('chatroom_switch_error', { error: error.message });
      endSpanError(switchSpan, error);
      
      // Fallback to original setter
      setActiveChatroomId(newChatroomId);
    }
  };

  // The title-bar bell toggles the mentions view and returns to the room it was opened from.
  const lastRoomRef = useRef(null);
  const toggleMentions = () => {
    if (activeChatroomId === "mentions") {
      const back = lastRoomRef.current;
      handleChatroomSwitch(useChatStore.getState().chatrooms.some((room) => room.id === back) ? back : null);
      return;
    }
    lastRoomRef.current = activeChatroomId;
    handleChatroomSwitch("mentions");
  };

  useEffect(() => {
    setCurrentChatroom(activeChatroomId);
  }, [activeChatroomId, setCurrentChatroom]);

  // Main asks for a room switch, e.g. when a "went live" notification is clicked.
  useEffect(() => {
    return window.app?.navigation?.onSelectChatroom?.((chatroomId) => {
      // Store ids are numbers and chat views compare them strictly; select by the room's own id.
      const roomId = findChatroomId(useChatStore.getState().chatrooms, chatroomId);
      if (roomId !== undefined) handleChatroomSwitch(roomId);
    });
  });

  return (
    <div className="chatPageContainer">
      <TitleBar
        mentionsOpen={activeChatroomId === "mentions"}
        onToggleMentions={toggleMentions}
        onToggleAddChatroom={() => setAddChatroomOpen((open) => !open)}
      />
      <div className="chatWrapper">
        <div className="chatNavigation">
          <Navbar currentChatroomId={activeChatroomId} onSelectChatroom={handleChatroomSwitch} />
          <AddChatroomDialog open={addChatroomOpen} onOpenChange={setAddChatroomOpen} onChatroomAdded={handleChatroomSwitch} />
        </div>

        <div className="chatContent">
          <PanelGroup direction="horizontal" className="chatPanels">
            <Panel defaultSize={splitPaneChatrooms.length > 0 ? 60 : 100} minSize={25}>
              {activeChatroomId && activeChatroomId !== "mentions" ? (
                <Chat
                  chatroomId={activeChatroomId}
                  composerId={MAIN_COMPOSER_ID}
                  kickUsername={kickUsername}
                  kickId={kickId}
                  settings={settings}
                  updateSettings={updateSettings}
                  showCloseButton={splitPaneChatrooms.length > 0}
                  onClose={handleCloseMainPanel}
                />
              ) : activeChatroomId === "mentions" ? (
                <Mentions
                  setActiveChatroom={setActiveChatroomId}
                  chatroomId={activeChatroomId}
                  showCloseButton={splitPaneChatrooms.length > 0}
                  onClose={handleCloseMainPanel}
                />
              ) : (
                <div className="chatroomsEmptyState">
                  <h1>No Chatrooms</h1>
                  <p>Add a chatroom with "CTRL"+"t" or the + button in the title bar</p>
                </div>
              )}
            </Panel>

            {splitPaneChatrooms.map((chatroomId, index) => (
                <Fragment key={chatroomId}>
                  <PanelResizeHandle className="resize-handle" />
                  <Panel defaultSize={40 / splitPaneChatrooms.length} minSize={20}>
                  <SplitPaneChat
                    chatroomId={chatroomId}
                    kickUsername={kickUsername}
                    kickId={kickId}
                    settings={settings}
                    updateSettings={updateSettings}
                    onClose={() => removeFromSplitPane(chatroomId)}
                  />
                </Panel>
              </Fragment>
            ))}
          </PanelGroup>
        </div>
      </div>
    </div>
  );
};

export default ChatPage;
