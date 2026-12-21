import "@assets/styles/pages/ChatPage.scss";
import { useState, useEffect, useLayoutEffect, useRef, useCallback, Fragment } from "react";
import { useShallow } from "zustand/shallow";
import { useSettings } from "../providers/SettingsProvider";
import useChatStore from "../providers/ChatProvider";
import Chat from "../components/Chat";
import { MAIN_COMPOSER_ID } from "../components/Chat/composerIdentity";
import Navbar from "../components/Navbar";
import { findChatroomId } from "../utils/liveNotifications";
import TitleBar from "../components/TitleBar";
import ConsoleStatusBar from "../components/ConsoleStatusBar";
import { LiquidGlassSidebarFooter, LiquidGlassSidebarHeader } from "../components/LiquidGlassSidebar";
import Mentions from "../components/Dialogs/Mentions";
import SplitPaneChat from "../components/SplitPaneChat";
import AddChatroomDialog from "../components/AddChatroomDialog";
import { PanelGroup, Panel, PanelResizeHandle } from "react-resizable-panels";
import { useStvPresenceTracking } from "../utils/stvChannelPresence";
import { useSettingsOpenRequests } from "../utils/useSettingsDialog";
import {
  MAIN_PANE_KEY,
  MIN_PANE_WIDTH_PX,
  anchorFor,
  minPaneSizePercent,
  nextPaneSizes,
  paneKey,
  evenNeighbourSizes,
  readSavedLayout,
  roomIdForKey,
  saveLayout,
  swapPaneKeys,
} from "../utils/splitPaneLayout";

const NO_PAIRS = [];

// Matches `.resize-handle { width: var(--space-02) }`.
const RESIZE_HANDLE_WIDTH_PX = 4;
// Matches `.resize-handle { height }` of the Console theme, whose panes stack vertically.
const CONSOLE_HANDLE_HEIGHT_PX = 8;
const LAYOUT_SAVE_DELAY_MS = 150;

// The main room saved with the split layout, if it can be shown next to the restored splits.
// A room paired in a combined view is restored as its Kick anchor.
const restoredMainChatroom = (saved) => {
  const { chatrooms, splitPaneChatrooms, pairs } = useChatStore.getState();
  const roomId = roomIdForKey(chatrooms, saved?.mainChatroomKey);
  if (roomId == null) return null;
  const id = anchorFor(pairs, roomId);
  if (splitPaneChatrooms.length === 0 || splitPaneChatrooms.includes(id)) return null;
  return id;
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
  const splitPaneChatrooms = useChatStore((state) => state.splitPaneChatrooms);
  const removeFromSplitPane = useChatStore((state) => state.removeFromSplitPane);
  const replaceInSplitPane = useChatStore((state) => state.replaceInSplitPane);
  const pairs = useChatStore((state) => state.pairs ?? NO_PAIRS);
  // Collect who 7TV reports in every open channel from the start, for the chatters dialog.
  const stvChannelIds = useChatStore(
    useShallow((state) => state.chatrooms.map((room) => room.streamerData?.user_id).filter(Boolean)),
  );
  useStvPresenceTracking(stvChannelIds);
  // The tray's Settings item reaches every theme, including those without a title bar.
  useSettingsOpenRequests();

  const [savedLayout] = useState(readSavedLayout);
  const [shownChatroomId, setActiveChatroomId] = useState(() => restoredMainChatroom(savedLayout));
  // A Twitch room in a combined view is shown by its Kick room, so the panel never names the hidden one.
  const activeChatroomId = anchorFor(pairs, shownChatroomId);
  const [mentionJump, setMentionJump] = useState(null);
  const [addChatroomOpen, setAddChatroomOpen] = useState(false);
  const kickUsername = localStorage.getItem("kickUsername");
  const kickId = localStorage.getItem("kickId");
  const isConsole = settings?.customTheme?.current === "console";
  const isLiquidGlass = settings?.customTheme?.current === "liquid-glass";
  const [appVersion, setAppVersion] = useState("");
  useEffect(() => {
    let active = true;
    window.app?.getAppInfo?.().then((info) => {
      if (active && info?.appVersion) setAppVersion(info.appVersion);
    }).catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // Pane sizes live in a ref: dragging must not re-render the chats. Each render derives the sizes for
  // the current panes from the last layout, so adding or removing a pane keeps the other sizes.
  const layoutRef = useRef(savedLayout && { keys: savedLayout.keys, sizes: savedLayout.sizes });
  const paneKeys = [MAIN_PANE_KEY, ...splitPaneChatrooms.map(paneKey)];
  const paneSizes = nextPaneSizes(layoutRef.current, paneKeys);

  const activeChatroomIdRef = useRef(activeChatroomId);
  activeChatroomIdRef.current = activeChatroomId;
  const saveTimerRef = useRef(null);
  const scheduleLayoutSave = () => {
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      if (layoutRef.current) saveLayout(activeChatroomIdRef.current, layoutRef.current);
    }, LAYOUT_SAVE_DELAY_MS);
  };
  useEffect(() => () => clearTimeout(saveTimerRef.current), []);

  // layoutRef keeps the sizes the user chose, not the ones the width floor forces, so widening the window
  // restores them. A changed pane set stores the intended sizes, before the floor clamps them.
  const groupRef = useRef(null);
  const applyingFloorRef = useRef(false);
  const handleLayout = (keys, sizes) => {
    if (applyingFloorRef.current || sizes.length !== keys.length) return;
    const previous = layoutRef.current;
    const samePanes = previous?.keys.length === keys.length && previous.keys.every((key, index) => key === keys[index]);
    layoutRef.current = { keys, sizes: samePanes ? sizes : nextPaneSizes(previous, keys) };
    scheduleLayoutSave();
  };

  // Panes keep MIN_PANE_WIDTH_PX; when the window is too narrow for all of them the pane area scrolls sideways.
  const contentRef = useRef(null);
  const [contentWidth, setContentWidth] = useState(0);
  useLayoutEffect(() => {
    const element = contentRef.current;
    if (!element) return undefined;
    const observer = new ResizeObserver(([entry]) => {
      // Rounded so resizing the window re-renders the chats every 8 px rather than every pixel.
      setContentWidth(Math.round(entry.contentRect.width / 8) * 8);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // Console stacks its panes. Each keeps `--console-pane-min-height` (header, composer and a couple of log rows,
  // smaller in short windows); when the window is too short for all of them the pane area scrolls vertically.
  const [consoleArea, setConsoleArea] = useState({ height: 0, minPane: 0 });
  useLayoutEffect(() => {
    const element = contentRef.current;
    if (!isConsole || !element) return undefined;
    const observer = new ResizeObserver(([entry]) => {
      const height = Math.round(entry.contentRect.height / 8) * 8;
      const minPane = parseFloat(getComputedStyle(element).getPropertyValue("--console-pane-min-height")) || 0;
      setConsoleArea((area) => (area.height === height && area.minPane === minPane ? area : { height, minPane }));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [isConsole]);
  const paneCount = paneKeys.length;
  const groupMinWidth =
    !isConsole && paneCount > 1 ? paneCount * MIN_PANE_WIDTH_PX + (paneCount - 1) * RESIZE_HANDLE_WIDTH_PX : undefined;
  const consoleMinHeight = consoleArea.minPane * paneCount + (paneCount - 1) * CONSOLE_HANDLE_HEIGHT_PX;
  // No floor until the size is measured: a guessed floor would clamp a restored layout.
  const minPaneSize = isConsole
    ? minPaneSizePercent(
        consoleArea.minPane && Math.max(consoleArea.height, consoleMinHeight),
        paneCount,
        CONSOLE_HANDLE_HEIGHT_PX,
        consoleArea.minPane,
      )
    : minPaneSizePercent(
        contentWidth && Math.max(contentWidth, groupMinWidth ?? 0),
        paneCount,
        RESIZE_HANDLE_WIDTH_PX,
      );

  // The library only nudges one panel at a time when a minimum grows, which fails when several panes are
  // below it at once. Re-apply the chosen sizes so every constraint is validated together.
  useLayoutEffect(() => {
    const group = groupRef.current;
    if (!group || paneSizes.length < 2) return;
    layoutRef.current = { keys: paneKeys, sizes: paneSizes };
    applyingFloorRef.current = true;
    try {
      group.setLayout(paneSizes);
    } finally {
      applyingFloorRef.current = false;
    }
  }, [minPaneSize]);

  // Bring a newly opened split into view when the pane area scrolls.
  const previousSplitCountRef = useRef(splitPaneChatrooms.length);
  useEffect(() => {
    if (splitPaneChatrooms.length > previousSplitCountRef.current) {
      const element = contentRef.current;
      element?.scrollTo(isConsole ? { top: element.scrollHeight } : { left: element.scrollWidth });
    }
    previousSplitCountRef.current = splitPaneChatrooms.length;
  }, [splitPaneChatrooms.length]);

  // Closing the main panel moves the first split into it.
  const handleCloseMainPanel = () => {
    if (splitPaneChatrooms.length > 0) {
      // Make the first split pane the new main panel
      const newMainChatroomId = splitPaneChatrooms[0];
      removeFromSplitPane(newMainChatroomId);
      handleChatroomSwitch(newMainChatroomId);
    }
  };

  // Combining pairs rooms while one may already be on screen: the main panel and the splits follow the
  // anchor without swapping places or changing to another room.
  useLayoutEffect(() => {
    if (shownChatroomId !== activeChatroomId) {
      setActiveChatroomId(activeChatroomId);
      if (useChatStore.getState().splitPaneChatrooms.includes(activeChatroomId)) removeFromSplitPane(activeChatroomId);
    }
    splitPaneChatrooms.forEach((id) => {
      const anchor = anchorFor(pairs, id);
      if (anchor === id) return;
      const splits = useChatStore.getState().splitPaneChatrooms;
      if (anchor === activeChatroomId || splits.includes(anchor)) {
        removeFromSplitPane(id);
      } else {
        layoutRef.current = swapPaneKeys(layoutRef.current, paneKey(id), paneKey(anchor));
        replaceInSplitPane(id, anchor);
        scheduleLayoutSave();
      }
    });
  }, [pairs, shownChatroomId, activeChatroomId, splitPaneChatrooms]);

  const handleChatroomSwitch = (requestedChatroomId) => {
    setMentionJump(null);
    const newChatroomId = anchorFor(useChatStore.getState().pairs, requestedChatroomId);
    const switchSpan = startSpan('chatroom.switch', {
      'chatroom.from': activeChatroomId || 'none',
      'chatroom.to': newChatroomId || 'none',
      'switch.type': newChatroomId === 'mentions' ? 'mentions' : 'chatroom'
    });
    
    const startTime = performance.now();

    // A room already open in a split swaps places with the main room instead of showing twice.
    const { chatrooms, splitPaneChatrooms: splits } = useChatStore.getState();
    if (newChatroomId != null && splits.includes(newChatroomId)) {
      const previousMainIsRoom = chatrooms.some((room) => room.id === activeChatroomId);
      if (previousMainIsRoom) {
        layoutRef.current = swapPaneKeys(layoutRef.current, paneKey(newChatroomId), paneKey(activeChatroomId));
        replaceInSplitPane(newChatroomId, activeChatroomId);
      } else {
        removeFromSplitPane(newChatroomId);
      }
    }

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

  const handleJumpToMention = (target) => {
    if (!useChatStore.getState().chatrooms.some((room) => room.id === target.chatroomId)) return;
    handleChatroomSwitch(target.chatroomId);
    setMentionJump(target);
  };

  const consumeMentionJump = useCallback((target) => {
    setMentionJump((pending) => (pending === target ? null : pending));
  }, []);

  // Puts another room in a split pane. The main room, or a room in another split, trades places with
  // the pane's room; each pane keeps its size.
  const handleChangeSplitRoom = (chatroomId, requestedChatroomId) => {
    const newChatroomId = anchorFor(useChatStore.getState().pairs, requestedChatroomId);
    if (newChatroomId === chatroomId) return;
    if (newChatroomId === activeChatroomId) {
      handleChatroomSwitch(chatroomId);
      return;
    }
    layoutRef.current = swapPaneKeys(layoutRef.current, paneKey(chatroomId), paneKey(newChatroomId));
    replaceInSplitPane(chatroomId, newChatroomId);
    // The main room is unchanged and the panel library reports no layout, so save the new keys here.
    scheduleLayoutSave();
  };

  // Tab clicks change the pane whose composer was last focused: main, or the split's room. The target
  // follows its pane, so it falls back to main once that split closes. Only the target's composer focuses
  // itself on mount, so a swap that remounts two panes keeps the target.
  const [focusedSplitId, setFocusedSplitId] = useState(null);
  const targetSplitId = splitPaneChatrooms.includes(focusedSplitId) ? focusedSplitId : null;
  const handlePaneFocus = (splitChatroomId) => (event) => {
    if (event.target.closest(".chatBoxContainer")) setFocusedSplitId(splitChatroomId);
  };
  const handleTabSelect = (newChatroomId) => {
    if (targetSplitId == null) {
      handleChatroomSwitch(newChatroomId);
      return;
    }
    handleChangeSplitRoom(targetSplitId, newChatroomId);
    setFocusedSplitId(anchorFor(useChatStore.getState().pairs, newChatroomId));
  };

  // Double-clicking a divider evens out the two panes beside it. The library's hit area is wider than the
  // handle, so the click can land on a pane; the handle under the pointer is the one not "inactive".
  const handlePanelsDoubleClick = () => {
    const group = groupRef.current;
    const handles = [...(contentRef.current?.querySelectorAll("[data-panel-resize-handle-id]") ?? [])];
    const index = handles.findIndex((handle) => handle.getAttribute("data-resize-handle-state") !== "inactive");
    if (!group || index === -1) return;
    group.setLayout(evenNeighbourSizes(group.getLayout(), index));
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
    scheduleLayoutSave();
  }, [activeChatroomId, setCurrentChatroom]);

  // Main asks for a room switch, e.g. when a "went live" notification is clicked.
  useEffect(() => {
    return window.app?.navigation?.onSelectChatroom?.((chatroomId) => {
      // Store ids are numbers and chat views compare them strictly; select by the room's own id.
      const roomId = findChatroomId(useChatStore.getState().chatrooms, chatroomId);
      if (roomId !== undefined) handleChatroomSwitch(roomId);
    });
  });

  const shownRoomCount =
    (activeChatroomId && activeChatroomId !== "mentions" ? 1 : 0) + splitPaneChatrooms.length;

  return (
    <div className="chatPageContainer">
      {!isLiquidGlass && (
        <TitleBar
          swiss={settings?.customTheme?.current === "swiss"}
          isConsole={isConsole}
          mentionsOpen={activeChatroomId === "mentions"}
          onToggleMentions={toggleMentions}
          onToggleAddChatroom={() => setAddChatroomOpen((open) => !open)}
        />
      )}
      <div className="chatWrapper">
        <div className="chatNavigation">
          {isLiquidGlass && (
            <LiquidGlassSidebarHeader onToggleAddChatroom={() => setAddChatroomOpen((open) => !open)} />
          )}
          <Navbar
            currentChatroomId={activeChatroomId}
            onSelectChatroom={handleChatroomSwitch}
            selectedChatroomId={targetSplitId ?? activeChatroomId}
            onTabSelect={handleTabSelect}
          />
          {isLiquidGlass && (
            <LiquidGlassSidebarFooter
              mentionsOpen={activeChatroomId === "mentions"}
              onToggleMentions={toggleMentions}
            />
          )}
          <AddChatroomDialog open={addChatroomOpen} onOpenChange={setAddChatroomOpen} onChatroomAdded={handleChatroomSwitch} />
        </div>

        <div className="chatContent" ref={contentRef} onDoubleClick={handlePanelsDoubleClick}>
          <PanelGroup
            ref={groupRef}
            direction={isConsole ? "vertical" : "horizontal"}
            className="chatPanels"
            style={isConsole ? { "--console-pane-count": paneCount } : groupMinWidth ? { minWidth: groupMinWidth } : undefined}
            onLayout={(sizes) => handleLayout(paneKeys, sizes)}>
            {/* The library uses a panel id as the element's DOM id; "main" would match the app root's #main styles. */}
            <Panel
              id="chatPane-main"
              order={0}
              defaultSize={paneSizes[0]}
              minSize={minPaneSize}
              onFocus={handlePaneFocus(null)}>
              {activeChatroomId && activeChatroomId !== "mentions" ? (
                <Chat
                  chatroomId={activeChatroomId}
                  composerId={MAIN_COMPOSER_ID}
                  mentionJump={mentionJump}
                  onMentionJumpConsumed={consumeMentionJump}
                  kickUsername={kickUsername}
                  kickId={kickId}
                  settings={settings}
                  updateSettings={updateSettings}
                  showCloseButton={splitPaneChatrooms.length > 0}
                  closeLabel="Close main pane"
                  onClose={handleCloseMainPanel}
                  autoFocus={targetSplitId == null}
                />
              ) : activeChatroomId === "mentions" ? (
                <Mentions
                  setActiveChatroom={handleChatroomSwitch}
                  onJumpToMention={handleJumpToMention}
                  settings={settings}
                  showCloseButton={splitPaneChatrooms.length > 0}
                  onClose={handleCloseMainPanel}
                />
              ) : (
                <div className="chatroomsEmptyState">
                  <h1>No Chatrooms</h1>
                  {["cobalt", "swiss", "console", "liquid-glass"].includes(settings?.customTheme?.current) ? (
                    <button type="button" className="emptyAddRoom" aria-haspopup="dialog" onClick={() => setAddChatroomOpen(true)}>
                      Add chatroom <kbd>Ctrl + T</kbd>
                    </button>
                  ) : (
                    <p>Add a chatroom with "CTRL"+"t" or the + button in the title bar</p>
                  )}
                </div>
              )}
            </Panel>

            {/* Panels are keyed by slot: a room swapped into a slot keeps the panel. A remounted panel renders
                its defaultSize until the group's layout changes, which a same-size swap never does. */}
            {splitPaneChatrooms.map((chatroomId, index) => (
              <Fragment key={`slot-${index + 1}`}>
                <PanelResizeHandle className="resize-handle" />
                <Panel
                  id={`chatPane-slot-${index + 1}`}
                  order={index + 1}
                  defaultSize={paneSizes[index + 1]}
                  minSize={minPaneSize}
                  onFocus={handlePaneFocus(chatroomId)}>
                  <SplitPaneChat
                    key={chatroomId}
                    chatroomId={chatroomId}
                    kickUsername={kickUsername}
                    kickId={kickId}
                    settings={settings}
                    updateSettings={updateSettings}
                    onClose={() => removeFromSplitPane(chatroomId)}
                    autoFocus={chatroomId === targetSplitId}
                  />
                </Panel>
              </Fragment>
            ))}
          </PanelGroup>
        </div>
      </div>
      {isConsole && <ConsoleStatusBar shownRoomCount={shownRoomCount} appVersion={appVersion} />}
    </div>
  );
};

export default ChatPage;
