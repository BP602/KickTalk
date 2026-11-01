import "@assets/styles/pages/ChatPage.scss";
import { useState, useEffect, Fragment } from "react";
import { useSettings } from "../providers/SettingsProvider";
import useChatStore, { MAX_SPLIT_PANE_COUNT } from "../providers/ChatProvider";
import Chat from "../components/Chat";
import { MAIN_COMPOSER_ID } from "../components/Chat/composerIdentity";
import Navbar from "../components/Navbar";
import { findChatroomId } from "../utils/liveNotifications";
import TitleBar from "../components/TitleBar";
import Mentions from "../components/Dialogs/Mentions";
import SplitPaneChat from "../components/SplitPaneChat";
import { PanelGroup, Panel, PanelResizeHandle } from "react-resizable-panels";

// Telemetry monitoring hook
const useTelemetryMonitoring = () => {
  useEffect(() => {
    const collectMetrics = () => {
      try {
        // Collect DOM node count
        const domNodeCount = document.querySelectorAll('*').length;
        window.app?.telemetry?.recordDomNodeCount(domNodeCount);

        // Collect renderer memory usage
        if (performance.memory) {
          const memoryData = {
            jsHeapUsedSize: performance.memory.usedJSHeapSize,
            jsHeapTotalSize: performance.memory.totalJSHeapSize,
            jsHeapSizeLimit: performance.memory.jsHeapSizeLimit
          };
          window.app?.telemetry?.recordRendererMemory(memoryData);
        }
      } catch (error) {
        console.warn('Telemetry collection failed:', error);
      }
    };

    // Collect metrics initially
    collectMetrics();

    // Set up periodic collection every 10 seconds for testing
    const interval = setInterval(collectMetrics, 10000);

    return () => clearInterval(interval);
  }, []);
};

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

  const [activeChatroomId, setActiveChatroomId] = useState(null);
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

  // Enable telemetry monitoring
  useTelemetryMonitoring();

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
      <TitleBar />
      <div className="chatWrapper">
        <div className="chatNavigation">
          <Navbar currentChatroomId={activeChatroomId} kickId={kickId} onSelectChatroom={handleChatroomSwitch} />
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
                  <p>Add a chatroom by using "CTRL"+"t" or clicking Add button</p>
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
