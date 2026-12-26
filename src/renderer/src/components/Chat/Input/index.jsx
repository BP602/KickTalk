import "../../../assets/styles/components/Chat/Input.scss";
import clsx from "clsx";
import { Button, IconButton } from "@carbon/react";
import {
  $getRoot,
  KEY_ENTER_COMMAND,
  COMMAND_PRIORITY_HIGH,
  KEY_ARROW_UP_COMMAND,
  KEY_ARROW_DOWN_COMMAND,
  KEY_TAB_COMMAND,
  $createTextNode,
  $getSelection,
  $isRangeSelection,
  TextNode,
  KEY_BACKSPACE_COMMAND,
  KEY_SPACE_COMMAND,
  COMMAND_PRIORITY_CRITICAL,
  $getNodeByKey,
  $createParagraphNode,
} from "lexical";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAllStvEmotes } from "../hooks/useAllStvEmotes";
import { AutoFocusPlugin } from "@lexical/react/LexicalAutoFocusPlugin";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $rootTextContent } from "@lexical/text";
import useChatStore from "../../../providers/ChatProvider";
import useCosmeticsStore from "../../../providers/CosmeticsProvider";

import EmoteDialogs from "./EmoteDialogs";
import { useShallow } from "zustand/react/shallow";
import { EmoteNode } from "./EmoteNode";
import EmoteImage from "../../Cosmetics/EmoteImage";
import { kickEmoteInputRegex, CHAT_ERROR_CODES } from "@utils/constants";
import { XIcon, LockIcon, CaretDownIcon } from "@phosphor-icons/react";
import PlatformLogo from "../PlatformLogo";
import SendButton from "../SendButton";
import InfoBar from "./InfoBar";
import ChatModeIndicator from "./ChatModeIndicator";
import { getChatModes } from "./chatModes";
import { MessageParser } from "../../../utils/MessageParser";
import { isModeEnabled, chatModeMatches } from "../../../utils/ChatUtils";
import { recordChatModeFeatureUsage } from "../../../telemetry/chatModeTelemetry";
import { useAccessibleKickEmotes } from "./useAccessibleKickEmotes";
import { useSettings } from "../../../providers/SettingsProvider";
import { isReplyForComposer, MAIN_COMPOSER_ID } from "../composerIdentity";
import { getChatSendFailure } from "../../../utils/chatErrors";
import { COUNTER_FROM, MAX_MESSAGE_LENGTH, countCodePoints } from "../../../utils/messageLimit";

const onError = (error) => {
  console.error(error);
};

// Telemetry helpers
const getRendererTracer = () =>
  (typeof window !== 'undefined' && (window.__KT_TRACER__ || window.__KT_TRACE_API__?.trace?.getTracer?.('kicktalk-renderer-chat-input'))) || null;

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

const theme = {
  ltr: "ltr",
  paragraph: "editor-paragraph",
  placeholder: "editor-placeholder",
};

// Helper function to check if editor content contains only emotes and whitespace
const isEmoteOnlyContent = (editor) => {
  let hasOnlyEmotesAndWhitespace = true;
  let hasAnyContent = false;

  editor.getEditorState().read(() => {
    const root = $getRoot();

    root.getChildren().forEach(child => {
      child.getChildren().forEach(node => {
        hasAnyContent = true;

        if (node.getType() === 'emote') {
          // EmoteNode is allowed
          return;
        } else if (node.getType() === 'text') {
          // TextNode is only allowed if it contains only whitespace
          const textContent = node.getTextContent();
          if (textContent.trim().length > 0) {
            hasOnlyEmotesAndWhitespace = false;
          }
        } else {
          // Any other node type is not allowed
          hasOnlyEmotesAndWhitespace = false;
        }
      });
    });
  });

  // Must have some content and it must be only emotes and whitespace
  return hasAnyContent && hasOnlyEmotesAndWhitespace;
};

const messageHistory = new Map();

const rememberSentMessage = (chatroomId, content) => {
  const history = messageHistory.get(chatroomId);
  messageHistory.set(chatroomId, {
    sentMessages: [...(history?.sentMessages || []), content],
    selectedIndex: undefined,
    stash: undefined,
  });
};

const TELEMETRY_PROMPT_DISMISSED_KEY = "kicktalk.telemetryPromptDismissed";
const TELEMETRY_PROMPT_DISMISSAL_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days

const persistTelemetryPromptDismissal = () => {
  if (typeof window === "undefined") return null;

  const record = { dismissedAt: new Date().toISOString() };

  try {
    window.localStorage.setItem(
      TELEMETRY_PROMPT_DISMISSED_KEY,
      JSON.stringify(record),
    );
  } catch (error) {
    console.warn("[ChatInput]: Failed to persist telemetry prompt dismissal", error);
    return null;
  }

  return record;
};

const readTelemetryPromptDismissal = () => {
  if (typeof window === "undefined") return null;

  try {
    const storedValue = window.localStorage.getItem(TELEMETRY_PROMPT_DISMISSED_KEY);
    if (!storedValue) return null;

    if (storedValue === "true") {
      // migrate legacy boolean flag to structured record
      return persistTelemetryPromptDismissal();
    }

    try {
      const parsed = JSON.parse(storedValue);
      if (parsed?.dismissedAt) {
        const dismissedAt = new Date(parsed.dismissedAt);
        if (!Number.isNaN(dismissedAt.getTime())) {
          return { dismissedAt: dismissedAt.toISOString() };
        }
      }
    } catch {
      // fall through to attempt parsing a plain ISO string
    }

    const asDate = new Date(storedValue);
    if (!Number.isNaN(asDate.getTime())) {
      const record = { dismissedAt: asDate.toISOString() };
      try {
        window.localStorage.setItem(
          TELEMETRY_PROMPT_DISMISSED_KEY,
          JSON.stringify(record),
        );
      } catch (error) {
        console.warn("[ChatInput]: Failed to migrate telemetry prompt dismissal", error);
      }
      return record;
    }
  } catch (error) {
    console.warn("[ChatInput]: Failed to read telemetry prompt dismissal state", error);
  }

  return null;
};

export const EmoteSuggestions = memo(
  ({ suggestions, onSelect, selectedIndex, userChatroomInfo }) => {
    const suggestionsRef = useRef(null);
    const selectedSuggestionRef = useRef(null);

    const canUseEmote = useCallback(
      (emote) => {
        if (!emote) return false;
        if (emote.__allowUse !== undefined) {
          return emote.__allowUse;
        }
        return !emote?.subscribers_only || Boolean(userChatroomInfo?.subscription);
      },
      [userChatroomInfo?.subscription],
    );

    useEffect(() => {
      if (!suggestionsRef.current) return;

      const selectedElement = selectedSuggestionRef.current;
      if (!selectedElement) return;

      selectedElement.scrollIntoView({ block: "center", behavior: "instant" });
    }, [selectedIndex]);

    if (!suggestions?.length) return null;

    return (
      <div className={clsx("inputSuggestionsWrapper", suggestions?.length && "show")} ref={suggestionsRef}>
        <div className="inputSuggestions">
          {suggestions?.map((emote, i) => {
            return (
              <div
                key={`${emote.platform}-${emote.type ?? emote.__sectionKey ?? ""}-${emote.id}-${emote.name}`}
                ref={selectedIndex === i ? selectedSuggestionRef : null}
                disabled={!canUseEmote(emote)}
                className={clsx(
                  "inputSuggestion",
                  selectedIndex === i && "selected",
                  !canUseEmote(emote) && "emoteItemSubscriberOnly",
                )}
                onClick={() => {
                  if (!canUseEmote(emote)) return;
                  onSelect(emote);
                }}>
                <div className="inputSuggestionImage">
                  <EmoteImage
                    type={emote?.platform === "7tv" ? "stv" : "kick"}
                    id={emote?.id}
                    file={emote?.file}
                    className="emote"
                    alt={emote?.name}
                    title={emote?.name}
                    width={emote?.platform === "7tv" ? emote?.width : "32px"}
                    height={emote?.platform === "7tv" ? emote?.height : "32px"}
                    loading="lazy"
                    fetchpriority="low"
                    decoding="async"
                  />
                  {emote?.subscribers_only && !canUseEmote(emote) && (
                    <div className="emoteItemSubscriberLock">
                      <LockIcon size={16} weight="fill" aria-label="Subscriber" />
                    </div>
                  )}
                </div>
                <div className="inputSuggestionInfo">
                  <span>{emote?.name}</span>
                  <div className="emoteTags">
                    {emote?.subscribers_only && <span>SUB</span>}
                    {emote?.type && <span>{emote.type?.toUpperCase()}</span>}
                    <span>{emote?.platform?.toUpperCase()}</span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  },
  (prevProps, nextProps) => {
    return (
      prevProps.selectedIndex === nextProps.selectedIndex &&
      prevProps.suggestions === nextProps.suggestions &&
      prevProps.selectedTabIndex === nextProps.selectedTabIndex &&
      prevProps.tabSuggestions === nextProps.tabSuggestions &&
      prevProps.userChatroomInfo === nextProps.userChatroomInfo
    );
  },
);

const ChatterSuggestions = memo(
  ({ suggestions, onSelect, selectedIndex }) => {
    const suggestionsRef = useRef(null);
    const selectedSuggestionRef = useRef(null);

    useEffect(() => {
      if (!suggestionsRef.current) return;

      const selectedElement = selectedSuggestionRef.current;
      if (!selectedElement) return;

      selectedElement.scrollIntoView({ block: "center", behavior: "instant" });
    }, [selectedIndex]);

    if (!suggestions?.length) return null;

    return (
      <div className={clsx("inputSuggestionsWrapper", suggestions?.length && "show")} ref={suggestionsRef}>
        <div className="inputSuggestions">
          {suggestions.map((chatter, i) => {
            return (
              <div
                key={chatter?.id}
                ref={selectedIndex === i ? selectedSuggestionRef : null}
                className={clsx("inputSuggestion", selectedIndex === i && "selected")}
                onClick={() => {
                  onSelect(chatter);
                }}>
                <div className="inputSuggestionInfo">
                  <span>{chatter?.username}</span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  },
  (prevProps, nextProps) => {
    return prevProps.selectedIndex === nextProps.selectedIndex && prevProps.suggestions === nextProps.suggestions;
  },
);

// `showSend` names the themed Send button style ("swiss" or "console"); falsy renders none.
const KeyHandler = ({
  chatroomId,
  onSendMessage,
  onSendThreadReply,
  allStvEmotes,
  getReplyData,
  clearReplyData,
  showSend,
}) => {
  const [editor] = useLexicalComposerContext();
  const [emoteSuggestions, setEmoteSuggestions] = useState([]);
  const [chatterSuggestions, setChatterSuggestions] = useState([]);
  const [tabSuggestions, setTabSuggestions] = useState([]);
  const [selectedTabIndex, setSelectedTabIndex] = useState(0);
  const [selectedEmoteIndex, setSelectedEmoteIndex] = useState(0);
  const [selectedChatterIndex, setSelectedChatterIndex] = useState(0);
  const [position, setPosition] = useState(null);
  const [tabCycleInfo, setTabCycleInfo] = useState({ originalWord: "", emoteNodeKey: null });

  const resetTabSuggestions = () => {
    setTabSuggestions([]);
    setSelectedTabIndex(0);
  };

  const userChatroomInfo = useChatStore(
    useShallow((state) => state.chatrooms.find((room) => room.id === chatroomId)?.userChatroomInfo),
  );
  const kickEmotes = useAccessibleKickEmotes(chatroomId);
  const chatroomInfo = useChatStore(useShallow((state) => state.chatrooms.find((room) => room.id === chatroomId)?.chatroomInfo));
  const initialChatroomInfo = useChatStore(useShallow((state) => state.chatrooms.find((room) => room.id === chatroomId)?.initialChatroomInfo));
  const addMessage = useChatStore((state) => state.addMessage);

  const canUseEmote = useCallback(
    (emote) => {
      if (!emote) return false;
      if (emote.__allowUse !== undefined) {
        return emote.__allowUse;
      }
      return !emote?.subscribers_only || Boolean(userChatroomInfo?.subscription);
    },
    [userChatroomInfo?.subscription],
  );

  const searchEmotes = useCallback(
    (text) => {
      const searchSpan = startSpan('chat.input.emote_search', {
        'search.query_length': (text || '').length
      });
      
      const startTime = performance.now();
      
      try {
        if (!text) {
          endSpanOk(searchSpan);
          return [];
        }
        
        const transformedText = text.toLowerCase();

        const sevenTvResults =
          allStvEmotes
            ?.flatMap((emoteSet) => emoteSet.emotes)
            ?.filter((emote) => emote.name.toLowerCase().includes(transformedText)) || [];

        const kickResults =
          kickEmotes
            ?.flatMap((emoteSet) => emoteSet.emotes || [])
            ?.filter((emote) => emote.name.toLowerCase().includes(transformedText)) || [];

        const allResults = [...sevenTvResults, ...kickResults];

        searchSpan?.setAttributes?.({
          'search.seventv_matches': sevenTvResults.length,
          'search.kick_matches': kickResults.length,
          'search.total_matches': allResults.length
        });

        // Sort by relevance exact match first
        const sortedResults = allResults.sort((a, b) => {
          const aName = a.name.toLowerCase();
          const bName = b.name.toLowerCase();

          if (aName === transformedText && bName !== transformedText) return -1;
          if (bName === transformedText && aName !== transformedText) return 1;

          if (aName.startsWith(transformedText) && !bName.startsWith(transformedText)) return -1;
          if (bName.startsWith(transformedText) && !aName.startsWith(transformedText)) return 1;

          return aName.localeCompare(bName);
        });

        const results = sortedResults.slice(0, 20);
        const processingTime = performance.now() - startTime;
        
        searchSpan?.setAttributes?.({
          'search.results_returned': results.length,
          'search.processing_time_ms': processingTime,
          'slo.target_ms': 100, // 100ms SLO target for emote search
          'slo.violation': processingTime > 100
        });
        
        // Add SLO violation event if search was slow
        if (processingTime > 100) {
          searchSpan?.addEvent?.('slo_violation_detected', {
            operation: 'emote_search',
            target_ms: 100,
            actual_ms: processingTime,
            query_length: text.length,
            total_emotes_searched: sevenTvResults.length + kickResults.length,
            severity: processingTime > 200 ? 'critical' : 'warning'
          });
        }
        
        searchSpan?.addEvent?.('emote_search_completed');
        endSpanOk(searchSpan);
        
        return results;
      } catch (error) {
        endSpanError(searchSpan, error);
        return [];
      }
    },
    [allStvEmotes, kickEmotes],
  );

  const searchChatters = useCallback(
    (text) => {
      if (!text) return [];
      const transformedText = text.toLowerCase();
      const chatters = useChatStore.getState().chatters[chatroomId];

      return chatters?.filter((chatter) => chatter.username.toLowerCase().includes(transformedText))?.slice(0, 10) || [];
    },
    [chatroomId],
  );

  const insertEmote = useCallback(
    (emote) => {
      if (!canUseEmote(emote)) return;
      editor.update(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) return;

        const node = selection.anchor.getNode();
        const textContent = node.getTextContent();
        const cursorOffset = selection.anchor.offset;
        const colonIndex = textContent.indexOf(":");
        if (colonIndex === -1) return;

        const textBefore = textContent.slice(0, colonIndex);
        const textAfter = textContent.slice(cursorOffset);
        if (node instanceof TextNode) {
          node.setTextContent(textBefore);
        }

        if (!emote?.platform) return;
        const emoteNode = new EmoteNode(emote.id, emote.name, emote.platform);
        selection.insertNodes([emoteNode, $createTextNode(" ")]);

        if (textAfter) {
          selection.insertNodes([$createTextNode(textAfter)]);
        }
      });

      setEmoteSuggestions([]);
      setSelectedEmoteIndex(null);
      setPosition(null);
    },
    [editor, canUseEmote],
  );

  const insertChatterMention = useCallback(
    (chatter) => {
      editor.update(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) return;

        const node = selection.anchor.getNode();
        if (!node) return;

        const textContent = node.getTextContent();
        const cursorOffset = selection.anchor.offset;

        // Find last '@' before cursor
        const atIndex = textContent.lastIndexOf("@", cursorOffset);
        if (atIndex === -1) return;

        const textBefore = textContent.slice(0, atIndex);
        const textAfter = textContent.slice(cursorOffset);

        // Replace node text up to '@'
        if (node instanceof TextNode) {
          node.setTextContent(textBefore);
        }

        // Insert @mention and restore following text
        const mentionNode = $createTextNode(`@${chatter.username} `);
        selection.insertNodes([mentionNode]);

        if (textAfter) {
          const afterNode = $createTextNode(textAfter);
          selection.insertNodes([afterNode]);
        }
      });

      setChatterSuggestions([]);
      setSelectedChatterIndex(null);
      setPosition(null);
    },
    [editor],
  );

  // The one send path: the Enter key and the Send button both end here, so every guard applies to either.
  const submitContent = useCallback((content, { ctrlKey = false, repeat = false } = {}) => {
    if (!content.trim()) return;
    // Over the limit the draft stays as it is, with the counter showing why.
    if (countCodePoints(content) > MAX_MESSAGE_LENGTH) return;

    if (onSendThreadReply) {
      if (!repeat) onSendThreadReply(content, editor, ctrlKey);
      return;
    }

    // Check if chatroom is in emote mode
    const chatModeValue =
      chatroomInfo?.chat_mode ??
      initialChatroomInfo?.chatroom?.chat_mode ??
      initialChatroomInfo?.chat_mode;

    const isEmoteMode =
      isModeEnabled(chatroomInfo?.emotes_mode) ||
      isModeEnabled(initialChatroomInfo?.chatroom?.emotes_mode) ||
      chatModeMatches(chatModeValue, "emote");

    if (isEmoteMode) {
      // In emote mode, validate that content contains only emotes
      if (!isEmoteOnlyContent(editor)) {
        // Show error message for emote mode violation
        addMessage(chatroomId, {
          id: crypto.randomUUID(),
          type: "system",
          content: CHAT_ERROR_CODES.EMOTES_ONLY_ERROR,
          timestamp: new Date().toISOString(),
        });
        try {
          recordChatModeFeatureUsage('chat_mode_enforcement', 'blocked', {
            chatroom_id: String(chatroomId),
            reason: 'non_emote_content',
            message_length: content.length,
          });
        } catch (err) {
          window.app?.telemetry?.recordError?.(err, {
            operation: 'chat_mode_enforcement',
            chatroom_id: String(chatroomId),
          });
        }
        return; // Prevent sending but don't clear input
      }
    }

    onSendMessage(content);

    editor.update(() => {
      if (!ctrlKey) $getRoot().clear();
    });

    // Close reply input if open after entering message
    if (getReplyData()) {
      clearReplyData();
    }
  }, [addMessage, chatroomId, chatroomInfo, initialChatroomInfo, editor, onSendMessage, onSendThreadReply, getReplyData, clearReplyData]);

  useEffect(() => {
    if (!editor) return;

    const registeredCommands = [
      editor.registerCommand(
        KEY_ARROW_UP_COMMAND,
        (e) => {
          e.preventDefault();
          if (emoteSuggestions?.length) {
            setSelectedEmoteIndex((prev) => (prev <= 0 ? emoteSuggestions.length - 1 : prev - 1));
            return true;
          }

          if (chatterSuggestions?.length) {
            setSelectedChatterIndex((prev) => (prev <= 0 ? chatterSuggestions.length - 1 : prev - 1));
            return true;
          }

          const history = messageHistory.get(chatroomId);
          if (!history?.sentMessages?.length) return false;

          const currentIndex = history.selectedIndex !== undefined ? history.selectedIndex - 1 : history.sentMessages.length - 1;
          if (currentIndex < 0) return false;

          // The first recall keeps the unsent draft for ArrowDown to bring back.
          messageHistory.set(chatroomId, {
            ...history,
            selectedIndex: currentIndex,
            stash: history.selectedIndex === undefined ? $rootTextContent() : history.stash,
          });

          editor.update(() => {
            $getRoot().clear();

            const selection = $getSelection();
            if (!$isRangeSelection(selection)) return;

            const text = $createTextNode(history.sentMessages[currentIndex]);

            selection.insertNodes([text]);
          });

          return false;
        },
        COMMAND_PRIORITY_HIGH,
      ),

      editor.registerCommand(
        KEY_ARROW_DOWN_COMMAND,
        (e) => {
          e.preventDefault();
          if (emoteSuggestions?.length) {
            setSelectedEmoteIndex((prev) => (prev === null || prev >= emoteSuggestions.length - 1 ? 0 : prev + 1));
            return true;
          }

          if (chatterSuggestions?.length) {
            setSelectedChatterIndex((prev) => (prev === null || prev >= chatterSuggestions.length - 1 ? 0 : prev + 1));
            return true;
          }

          const history = messageHistory.get(chatroomId);
          if (!history?.sentMessages?.length) return false;

          // Only while browsing; past the newest entry the draft that browsing replaced comes back.
          if (history.selectedIndex === undefined) return false;
          const currentIndex = history.selectedIndex + 1;
          const restoring = currentIndex >= history.sentMessages.length;
          const recalled = restoring ? (history.stash ?? "") : history.sentMessages[currentIndex];

          messageHistory.set(chatroomId, {
            ...history,
            selectedIndex: restoring ? undefined : currentIndex,
            stash: restoring ? undefined : history.stash,
          });

          editor.update(() => {
            $getRoot().clear();

            const selection = $getSelection();
            if (!$isRangeSelection(selection)) return;

            selection.insertNodes([$createTextNode(recalled)]);
          });

          return true;
        },
        COMMAND_PRIORITY_HIGH,
      ),

      editor.registerCommand(
        KEY_ENTER_COMMAND,
        (e) => {
          if (e.shiftKey) return false;
          e.preventDefault();

          if (emoteSuggestions?.length > 0) {
            const emote = emoteSuggestions[selectedEmoteIndex];
            if (!canUseEmote(emote)) {
              return true;
            }
            insertEmote(emote);
            return true;
          }

          if (chatterSuggestions?.length > 0) {
            insertChatterMention(chatterSuggestions[selectedChatterIndex]);
            return true;
          }

          submitContent($rootTextContent(), e);
          return true;
        },
        COMMAND_PRIORITY_HIGH,
      ),

      ...[
        [KEY_ENTER_COMMAND, COMMAND_PRIORITY_CRITICAL],
        [KEY_SPACE_COMMAND, COMMAND_PRIORITY_CRITICAL],
        [KEY_BACKSPACE_COMMAND, COMMAND_PRIORITY_CRITICAL],
      ].map(([command, priority]) =>
        editor.registerCommand(
          command,
          () => {
            resetTabSuggestions();
            return false;
          },
          priority,
        ),
      ),

      editor.registerCommand(
        KEY_TAB_COMMAND,
        (e) => {
          if (e.shiftKey) return false;
          e.preventDefault();
          if (emoteSuggestions?.length) {
            const emote = emoteSuggestions[selectedEmoteIndex];
            if (!canUseEmote(emote)) {
              return true;
            }
            insertEmote(emote);
            return true;
          }
          if (chatterSuggestions?.length) {
            insertChatterMention(chatterSuggestions[selectedChatterIndex]);
            return true;
          }
          const selection = $getSelection();
          if (!$isRangeSelection(selection)) return false;
          const anchorNode = selection.anchor.getNode();
          if (!anchorNode) return false;
          editor.update(() => {
            if (tabSuggestions?.length && tabCycleInfo?.emoteNodeKey) {
              const previousEmoteNode = $getNodeByKey(tabCycleInfo.emoteNodeKey);
              if (previousEmoteNode && previousEmoteNode.__type === "emote") {
                previousEmoteNode.remove();
                const nextIndex = (selectedTabIndex + 1) % tabSuggestions.length;
                setSelectedTabIndex(nextIndex);
                const nextEmote = tabSuggestions[nextIndex];
                if (nextEmote?.id && nextEmote?.platform) {
                  const newEmoteNode = new EmoteNode(nextEmote.id, nextEmote.name, nextEmote.platform);
                  selection.insertNodes([newEmoteNode]);
                  setTabCycleInfo((prev) => ({
                    ...prev,
                    emoteNodeKey: newEmoteNode.getKey(),
                  }));
                }
              }

              return;
            }
            const textContent = anchorNode.getTextContent();
            const cursorOffset = selection.anchor.offset;
            const textBeforeCursor = textContent.slice(0, cursorOffset);
            const words = textBeforeCursor.split(/\s+/);

            const currentWord = words[words.length - 1];
            if (!currentWord) return;

            const emotesA = allStvEmotes[0]?.emotes ?? [];
            const emotesB = allStvEmotes[1]?.emotes ?? [];
            const emotesC = allStvEmotes[2]?.emotes ?? [];
            const foundEmotes = [...emotesA, ...emotesB, ...emotesC].filter((emote) =>
              emote.name.toLowerCase().startsWith(currentWord.toLowerCase()),
            );

            if (foundEmotes.length > 0) {
              const startIndex = textBeforeCursor.lastIndexOf(currentWord);
              const endIndex = startIndex + currentWord.length;
              const textBefore = textContent.slice(0, startIndex);
              const textAfter = textContent.slice(endIndex);
              if (anchorNode instanceof TextNode) {
                anchorNode.setTextContent(textBefore);
              }
              const emote = foundEmotes[0];
              setTabSuggestions(foundEmotes);
              setSelectedTabIndex(0);
              if (emote?.id && emote?.platform) {
                const emoteNode = new EmoteNode(emote.id, emote.name, emote.platform);
                selection.insertNodes([emoteNode]);
                setTabCycleInfo({
                  originalWord: currentWord,
                  emoteNodeKey: emoteNode.getKey(),
                });
              }
              if (textAfter) {
                selection.insertNodes([$createTextNode(textAfter)]);
              }
            }
          });
          return true;
        },
        COMMAND_PRIORITY_HIGH,
      ),

      editor.registerCommand(
        KEY_BACKSPACE_COMMAND,
        () => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection)) return false;

          const anchor = selection.anchor;
          const anchorNode = anchor.getNode();

          // CheckIcon if the paragraph contains an emote-like text
          if (anchorNode.getType() === "paragraph") {
            const textContent = anchorNode.getTextContent();
            const emoteMatch = textContent.match(/\[emote:(\d+):([^\]]+)\]/);

            if (emoteMatch) {
              // Find the child nodes of the paragraph
              const children = anchorNode.getChildren();

              children.forEach((child) => {
                if (child.getTextContent().includes(emoteMatch[0])) {
                  child.remove();
                }
              });

              return true;
            }
          }

          return false;
        },
        COMMAND_PRIORITY_HIGH,
      ),

      editor.registerUpdateListener(({ editorState }) => {
        const updateStartTime = performance.now();
        let updateSpan = null;
        
        editorState.read(() => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection)) {
            const renderTime = performance.now() - updateStartTime;
            
            // CheckIcon if we should emit telemetry based on duration and throttling
            const telemetryUtils = window.__KT_TELEMETRY_UTILS__;
            if (telemetryUtils?.shouldEmitLexicalUpdate?.(renderTime)) {
              updateSpan = startSpan('chat.input.lexical_update', {
                'update.has_selection': false,
                'chatroom.id': chatroomId,
                'update.render_time_ms': renderTime
              });
              endSpanOk(updateSpan);
            }
            return;
          }

          const node = selection.anchor.getNode();
          const textContent = node.getTextContent();
          const cursorOffset = selection.anchor.offset;

          const textBeforeCursor = textContent.slice(0, cursorOffset);
          const words = textBeforeCursor.split(/\s+/);
          const currentWord = words[words.length - 1];

          if (currentWord.startsWith(":")) {
            const query = currentWord.slice(1);
            const results = searchEmotes(query);
            setEmoteSuggestions(results);
            setSelectedEmoteIndex(0);
            setPosition([cursorOffset - query.length, cursorOffset]);
          } else if (currentWord.startsWith("@")) {
            const query = currentWord.slice(1);
            const results = searchChatters(query);
            setChatterSuggestions(results?.length ? results : null);
            setSelectedChatterIndex(0);
            setPosition([cursorOffset - query.length, cursorOffset]);
          } else {
            setEmoteSuggestions([]);
            setChatterSuggestions([]);
            setSelectedEmoteIndex(null);
            setSelectedChatterIndex(null);
            setPosition(null);
          }
          
          // Complete telemetry for this update (with throttling)
          const renderTime = performance.now() - updateStartTime;
          const telemetryUtils = window.__KT_TELEMETRY_UTILS__;
          
          if (telemetryUtils?.shouldEmitLexicalUpdate?.(renderTime)) {
            updateSpan = startSpan('chat.input.lexical_update', {
              'update.has_selection': true,
              'chatroom.id': chatroomId,
              'content.length': textContent.length,
              'cursor.offset': cursorOffset,
              'update.render_time_ms': renderTime,
              'update.completed': true
            });
            
            // Track performance for different render time ranges
            if (renderTime > 16) { // More than 1 frame at 60fps
              updateSpan?.addEvent?.('slow_render_detected', { render_time_ms: renderTime });
            }
            
            endSpanOk(updateSpan);
          }
        });
      }),
    ];


    return () => {
      registeredCommands.forEach((unregister) => unregister());
    };
  }, [
    editor,
    searchEmotes,
    searchChatters,
    emoteSuggestions,
    chatterSuggestions,
    selectedEmoteIndex,
    selectedChatterIndex,
    insertEmote,
    insertChatterMention,
    submitContent,
  ]);

  useEffect(() => {
    if (!editor) return;

    const handleKeyDown = (e) => {
      if (e.key !== "Tab") {
        resetTabSuggestions();
      }
    };

    const dom = editor.getRootElement();
    if (dom) {
      dom.addEventListener("keydown", handleKeyDown);
    }
    return () => {
      if (dom) {
        dom.removeEventListener("keydown", handleKeyDown);
      }
    };
  }, [editor]);

  return (
    <>
      <EmoteSuggestions
        suggestions={emoteSuggestions}
        position={position}
        selectedIndex={selectedEmoteIndex}
        onSelect={insertEmote}
        userChatroomInfo={userChatroomInfo}
      />

      <ChatterSuggestions suggestions={chatterSuggestions} selectedIndex={selectedChatterIndex} onSelect={insertChatterMention} />
      {showSend && (
        <SendButton
          theme={showSend}
          type="button"
          aria-label="Send message"
          title="Send message"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            submitContent(editor.getEditorState().read($rootTextContent));
            editor.focus();
          }}
        />
      )}
    </>
  );
};

// First occurrence wins, matching the old per-set scan: a locked emote also shadows a later duplicate.
const kickEmoteIndexes = new WeakMap();

const getKickEmoteIndex = (kickEmotes) => {
  if (!kickEmotes || typeof kickEmotes !== "object") return null;

  let index = kickEmoteIndexes.get(kickEmotes);
  if (index) return index;

  index = new Map();
  for (const set of kickEmotes) {
    if (!Array.isArray(set?.emotes)) continue;
    for (const emote of set.emotes) {
      if (!emote || index.has(emote.name)) continue;
      index.set(emote.name, emote);
    }
  }
  kickEmoteIndexes.set(kickEmotes, index);
  return index;
};

// The old transform split off one emote per pass, which restarted the regex at each new suffix start.
// Scanning each remaining suffix in sequence reproduces that exact matching; all results are then
// split and replaced in one pass so a long paste no longer hits Lexical's transform pass limit.
const collectEmoteMatches = (text, emoteIndex) => {
  const matches = [];
  let scanFrom = 0;

  while (scanFrom < text.length) {
    const suffix = text.slice(scanFrom);
    let found = null;

    for (const match of suffix.matchAll(kickEmoteInputRegex)) {
      const emoteName = match.groups?.emoteCase1 || match.groups?.emoteCase2;
      if (!emoteName) continue;

      const emote = emoteIndex.get(emoteName);
      if (emote && emote.__allowUse !== false) {
        found = { match, emoteName, emote };
        break;
      }
    }

    if (!found) break;

    const matchText = found.match[0].trim();
    const startIndex = scanFrom + found.match.index + found.match[0].indexOf(matchText);
    const endIndex = startIndex + matchText.length;

    matches.push({
      matchText,
      startIndex,
      endIndex,
      emoteId: found.emote.id,
      emoteName: found.emoteName,
      emotePlatform: found.emote.platform,
    });
    scanFrom = endIndex;
  }

  return matches;
};

const processEmoteInput = ({ node, kickEmotes }) => {
  const emoteIndex = getKickEmoteIndex(kickEmotes);
  if (!emoteIndex?.size) return;

  const text = node.getTextContent();
  const matches = collectEmoteMatches(text, emoteIndex);
  if (!matches.length) return;

  const splitOffsets = [];
  for (const { startIndex, endIndex } of matches) {
    splitOffsets.push(startIndex, endIndex);
  }

  const parts = node.splitText(...splitOffsets);
  let partIndex = 0;
  let lastIndex = 0;

  for (const { matchText, startIndex, endIndex, emoteId, emoteName, emotePlatform } of matches) {
    if (startIndex < lastIndex) continue;
    if (startIndex > lastIndex) partIndex++;

    const part = parts[partIndex++];
    if (part && part.getTextContent() === matchText && part.getParent()) {
      part.replace(new EmoteNode(emoteId, emoteName, emotePlatform));
      lastIndex = endIndex;
    }
  }
};

const EmoteTransformer = ({ chatroomId }) => {
  const [editor] = useLexicalComposerContext();
  const kickEmotes = useAccessibleKickEmotes(chatroomId);

  useEffect(() => {
    if (!editor) return;

    const unregister = editor.registerNodeTransform(TextNode, (node) => {
      processEmoteInput({ node, kickEmotes });
    });

    return () => {
      unregister();
    };
  }, [editor, kickEmotes]);
};

// Shows the serialized draft's length once the limit is near, counting an emote as the text that is sent.
const LengthCounter = () => {
  const [editor] = useLexicalComposerContext();
  const [length, setLength] = useState(0);

  useEffect(
    () =>
      editor.registerUpdateListener(({ editorState }) => {
        setLength(editorState.read(() => countCodePoints($rootTextContent())));
      }),
    [editor],
  );

  if (length < COUNTER_FROM) return null;
  return (
    <span
      className={clsx("chatInputCounter", length > MAX_MESSAGE_LENGTH && "over")}
      aria-label={`${length} of ${MAX_MESSAGE_LENGTH} characters`}>
      {length}/{MAX_MESSAGE_LENGTH}
    </span>
  );
};

const DraftManager = ({ chatroomId, onDraftChange }) => {
  const [editor] = useLexicalComposerContext();
  const saveDraftMessage = useChatStore((state) => state.saveDraftMessage);
  const getDraftMessage = useChatStore((state) => state.getDraftMessage);
  // Only whether the draft is empty leaves this editor, so typing does not update the composer around it.
  const report = useRef(onDraftChange);
  report.current = onDraftChange;
  const reported = useRef(false);
  const reportFilled = useCallback((filled) => {
    if (reported.current === filled) return;
    reported.current = filled;
    report.current?.(filled);
  }, []);

  useEffect(() => () => reportFilled(false), [reportFilled]);

  // Save draft on editor content changes
  useEffect(() => {
    if (!editor) return;

    const unregister = editor.registerUpdateListener(({ editorState }) => {
      editorState.read(() => {
        const content = $rootTextContent();
        saveDraftMessage(chatroomId, content);
        reportFilled(content.trim() !== "");
      });
    });

    return unregister;
  }, [editor, chatroomId, saveDraftMessage, reportFilled]);

  // Restore draft when chatroom changes
  useEffect(() => {
    if (!editor) return;

    const draft = getDraftMessage(chatroomId);
    if (draft) {
      editor.update(() => {
        const root = $getRoot();
        root.clear();
        const textNode = $createTextNode(draft);
        const paragraph = $createParagraphNode();
        paragraph.append(textNode);
        root.append(paragraph);
      });
    }
  }, [editor, chatroomId, getDraftMessage]);

  return null;
};

const ReplyCapture = ({ chatroomId, composerId, setReplyData, chatInputRef }) => {
  const [editor] = useLexicalComposerContext();
  const [error, setError] = useState(null);

  useEffect(() => {
    // Validate external API availability
    if (!window.app?.reply?.onData) {
      setError('Reply API not available');
      console.error('ReplyCapture: window.app.reply.onData is not available');
      return;
    }

    try {
      const cleanup = window.app.reply.onData((payload) => {
        // Only the composer this reply was raised from (or the main composer, for dialog origins) takes it.
        if (!isReplyForComposer(payload, { chatroomId, composerId })) return;
        const data = payload.message;
        try {
          // Validate reply data structure
          if (!data || typeof data !== 'object') {
            console.error('ReplyCapture: Invalid reply data received:', data);
            return;
          }

          // Validate required fields
          if (!data.id || !data.content || !data.sender) {
            console.error('ReplyCapture: Missing required fields in reply data:', data);
            
            // Create dedicated error span for telemetry
            (async () => {
              try {
                const { trace } = await import('@opentelemetry/api');
                const tracer = window.__KT_TRACER__ || trace.getTracer('kicktalk-renderer-reply');
                if (tracer) {
                  const span = tracer.startSpan('reply_capture_validation_error');
                  span.setAttributes({
                    'reply.validation.error': 'missing_required_fields',
                    'reply.data_type': data.type || 'unknown',
                    'reply.has_id': !!data.id,
                    'reply.has_content': !!data.content,
                    'reply.has_sender': !!data.sender,
                    'component': 'chat_input'
                  });
                  
                  const error = new Error('ReplyCapture: Missing required fields');
                  span.recordException(error);
                  span.setStatus({ code: 2, message: 'Validation failed' });
                  span.end();
                } else {
                  // Fallback to old recordError method
                  window.app?.telemetry?.recordError?.(new Error('ReplyCapture: Missing required fields'), {
                    area: 'reply_capture',
                    data_type: data.type,
                    has_id: !!data.id,
                    has_content: !!data.content,
                    has_sender: !!data.sender
                  });
                }
              } catch (e) {
                // Telemetry recording failed, but don't break the flow
              }
            })();
            return;
          }

          // Set reply data and trigger UI update
          setReplyData(chatroomId, data);

          // Focus the editor using requestAnimationFrame for better timing
          requestAnimationFrame(() => {
            try {
              if (chatInputRef?.current) {
                chatInputRef.current.focus();
              }
            } catch (focusError) {
              console.error('ReplyCapture: Failed to focus chat input:', focusError);
              // Non-critical error, don't prevent reply functionality
            }
          });
        } catch (dataHandlerError) {
          console.error('ReplyCapture: Error handling reply data:', dataHandlerError);
          setError('Failed to process reply data');
        }
      });

      return () => {
        try {
          if (typeof cleanup === 'function') {
            cleanup();
          }
        } catch (cleanupError) {
          console.error('ReplyCapture: Error during cleanup:', cleanupError);
          // Non-critical error during cleanup
        }
      };
    } catch (setupError) {
      console.error('ReplyCapture: Failed to setup reply handler:', setupError);
      setError('Failed to setup reply functionality');
    }
  }, [editor, setReplyData, chatroomId, composerId, chatInputRef]);

  // Render error state if needed
  if (error) {
    return (
      <div className="reply-capture-error" title={error}>
        <span>⚠️ Reply functionality unavailable</span>
      </div>
    );
  }

  return null;
};

const EmoteHandler = ({ chatroomId, userChatroomInfo, swiss }) => {
  const [editor] = useLexicalComposerContext();

  const handleEmoteClick = (emote) => {
    editor.focus();
    editor.update(() => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection)) return;

      if (emote?.platform) {
        const emoteNode = new EmoteNode(emote.id, emote.name, emote.platform);
        selection.insertNodes([emoteNode]);
      }
    });
  };

  return <EmoteDialogs chatroomId={chatroomId} handleEmoteClick={handleEmoteClick} userChatroomInfo={userChatroomInfo} swiss={swiss} />;
};

const initialConfig = {
  namespace: "chat",
  theme,
  onError,
  nodes: [EmoteNode],
  editorState: null,
  editable: true,
  editor: {
    disableSpellcheck: true,
  },
};

const ReplyHandler = ({ chatroomId, getReplyData, clearReplyData, allStvEmotes, settings, chatroom }) => {
  const replyData = getReplyData();
  return (
    <>
      {replyData && (
        <div className={clsx("replyInputContainer", replyData?.sender?.id && "show")}>
          <div className="replyInputBoxHead">
            <span>
              Replying to <b>@{replyData?.sender?.username}</b>
            </span>

            <IconButton
              kind="ghost"
              size="sm"
              label="Close"
              align="top-end"
              className="replyInputCloseButton"
              onClick={clearReplyData}>
              <XIcon size={16} weight="bold" aria-hidden="true" />
            </IconButton>
          </div>
          <div className="replyInputBoxContent">
            <span>
              <MessageParser
                type="reply"
                message={{ content: replyData?.content }}
                sevenTVEmotes={allStvEmotes}
                sevenTVSettings={settings?.sevenTV}
                userChatroomInfo={chatroom?.userChatroomInfo}
                chatroomId={chatroomId}
                chatroomName={chatroom?.username}
                subscriberBadges={chatroom?.streamerData?.subscriber_badges}
              />
            </span>
          </div>
        </div>
      )}
    </>
  );
};

const ChatInput = memo(
  ({
    chatroomId,
    composerId,
    replyThreadSessionId,
    settings,
    autoFocus = true,
    managedReply,
    onReplyChange,
    onDraftChange,
    leading,
    placeholder = "Send a message...",
  }) => {
    const { updateSettings: updateAppSettings } = useSettings();
    const sendMessage = useChatStore((state) => state.sendMessage);
    const sendReply = useChatStore((state) => state.sendReply);
    const chatroom = useChatStore(useShallow((state) => state.chatrooms.find((room) => room.id === chatroomId)));
    const isConsole = settings?.customTheme?.current === "console" && !replyThreadSessionId;
    const isLiquidGlass = settings?.customTheme?.current === "liquid-glass" && !replyThreadSessionId;
    // The real channel, not the tab nickname (`displayName`), so the destination survives a rename.
    const kickChannelName = chatroom?.username || "";
    const resolvedPlaceholder =
      placeholder !== "Send a message..." || !kickChannelName
        ? placeholder
        : isConsole
          ? `Type a message to ${kickChannelName}...`
          : isLiquidGlass
            ? `Message #${kickChannelName}`
            : placeholder;
    const replyDataRef = useRef(null);
    // Themed chrome (platform block, Send button) belongs to the chat panels, not the reply thread dialog.
    const swiss = settings?.customTheme?.current === "swiss" && !replyThreadSessionId;
    const [, setReplyUIUpdate] = useState(0); // Force re-renders when reply data changes
    const chatInputRef = useRef(null); // Ref for the chat input element
    const chatModes = useMemo(
      () => getChatModes(chatroom?.chatroomInfo, chatroom?.initialChatroomInfo),
      [chatroom?.chatroomInfo, chatroom?.initialChatroomInfo],
    );
    // Last accepted send in this room, and the last rejection that blocks chatting (see InfoBar).
    const lastSentAtRef = useRef(0);
    const [sendBlock, setSendBlock] = useState(null);
    const [threadStatus, setThreadStatus] = useState(null);
    const threadSendRef = useRef(null);

    // Replacing a thread invalidates its outstanding send before the new editor can receive input.
    useLayoutEffect(() => () => {
      threadSendRef.current?.stopTracking?.();
      threadSendRef.current = null;
    }, [replyThreadSessionId]);

    const handleSendThreadReply = useCallback(async (content, editor, keepDraft) => {
      if (threadSendRef.current) return;

      const send = { draftChanged: false };
      if (!keepDraft) {
        send.stopTracking = editor.registerTextContentListener((text) => {
          if (text !== content) send.draftChanged = true;
        });
      }
      threadSendRef.current = send;
      setThreadStatus("Sending reply…");

      let result;
      try {
        result = await window.app.replyThreadDialog.kickSend(replyThreadSessionId, content);
      } catch {
        // Use the generic safe error text rather than exposing an IPC rejection.
      }
      if (threadSendRef.current !== send) return;
      threadSendRef.current = null;
      send.stopTracking?.();

      if (!result?.ok) {
        setThreadStatus(getChatSendFailure({ code: result?.code }).reason);
        return;
      }

      if (!keepDraft && !send.draftChanged) {
        editor.update(() => {
          if ($rootTextContent() === content) $getRoot().clear();
        });
      }
      rememberSentMessage(chatroomId, content);
      setThreadStatus("Reply confirmed.");
    }, [chatroomId, replyThreadSessionId]);

    const noteSendBlock = useCallback(
      (code) => {
        if (code === "FOLLOWERS_ONLY_ERROR") {
          setSendBlock({ code });
        } else if (code === "SLOW_MODE_ERROR") {
          // Kick does not report the remaining wait; estimate it from our last accepted send,
          // else one full interval (5s when the room info lacks it).
          const now = Date.now();
          const intervalMs = (chatModes.slowSeconds || 5) * 1000;
          const nextAllowed = lastSentAtRef.current + intervalMs;
          setSendBlock({ code, until: nextAllowed > now ? nextAllowed : now + intervalMs });
        }
      },
      [chatModes.slowSeconds],
    );

    // Helper functions for managing reply data. Each reply is stored with the room it was raised in,
    // so this composer never reads or sends a reply that belongs to another room.
    const setReplyData = useCallback((targetChatroomId, message) => {
      if (onReplyChange) {
        onReplyChange(message);
      } else {
        replyDataRef.current = { chatroomId: targetChatroomId, message };
        setReplyUIUpdate(prev => prev + 1);
      }
    }, [onReplyChange]);

    const clearReplyData = useCallback(() => {
      if (onReplyChange) {
        onReplyChange(null);
      } else {
        replyDataRef.current = null;
        setReplyUIUpdate(prev => prev + 1);
      }
    }, [onReplyChange]);

    const getReplyData = useCallback(() => {
      if (onReplyChange) return managedReply;
      const target = replyDataRef.current;
      return target && String(target.chatroomId) === String(chatroomId) ? target.message : null;
    }, [chatroomId, managedReply, onReplyChange]);

    const allStvEmotes = useAllStvEmotes(chatroomId);

    const [showTelemetryPrompt, setShowTelemetryPrompt] = useState(false);

    useEffect(() => {
      if (!settings) {
        setShowTelemetryPrompt(false);
        return;
      }

      if (settings?.telemetry?.enabled) {
        setShowTelemetryPrompt(false);
        return;
      }

      const dismissalRecord = readTelemetryPromptDismissal();
      if (!dismissalRecord?.dismissedAt) {
        setShowTelemetryPrompt(true);
        return;
      }

      const dismissedAt = new Date(dismissalRecord.dismissedAt);
      if (Number.isNaN(dismissedAt.getTime())) {
        setShowTelemetryPrompt(true);
        return;
      }

      const now = Date.now();
      const age = now - dismissedAt.getTime();
      setShowTelemetryPrompt(age >= TELEMETRY_PROMPT_DISMISSAL_TTL_MS);
    }, [settings, settings?.telemetry?.enabled]);

    const handleEnableTelemetry = useCallback(async () => {
      try {
        await updateAppSettings?.("telemetry", {
          ...settings?.telemetry,
          enabled: true,
        });
      } catch (error) {
        console.warn("[ChatInput]: Failed to enable telemetry from prompt", error);
      }

      persistTelemetryPromptDismissal();

      setShowTelemetryPrompt(false);
    }, [settings?.telemetry, updateAppSettings]);

    const handleDismissTelemetryPrompt = useCallback(() => {
      persistTelemetryPromptDismissal();

      setShowTelemetryPrompt(false);
    }, []);

    // Reset selected index when changing chatrooms
    useEffect(() => {
      const history = messageHistory.get(chatroomId);
      if (!onReplyChange) clearReplyData();
      lastSentAtRef.current = 0;
      setSendBlock(null);
      if (history) {
          messageHistory.set(chatroomId, {
          ...history,
          selectedIndex: undefined,
          stash: undefined,
        });
      }
    }, [chatroomId, clearReplyData, onReplyChange]);


    const handleSendMessage = useCallback(
      async (content) => {
        const messageSpan = startSpan('chat.input.send_message', {
          'message.length': content?.length || 0,
          'message.type': content?.startsWith('/') ? 'command' : 'regular',
          'chatroom.id': chatroomId
        });
        const sendContext = { parentSpan: messageSpan };
        
        const startTime = performance.now();
        
        try {
          if (content.startsWith("/")) {
          const commandParts = content.slice(1).trim().split(" ");
          const command = commandParts[0];
          let usernameInput = commandParts[1];
          if (!usernameInput) return;

          // Strip out the '@' from the username if it exists
          if (usernameInput.startsWith("@")) {
            usernameInput = usernameInput.slice(1);
          }

          if (command) {
            const user = await window.app.kick.getUserChatroomInfo(chatroom.username, usernameInput);
            if (!user?.data?.id) return;

            const sender = {
              id: user.data.id,
              username: user.data.username,
              slug: user.data.slug,
            };

            window.app.userDialog.open({
              sender,
              fetchedUser: user?.data,
              chatroomId,
              sevenTVEmotes: allStvEmotes,
              subscriberBadges: chatroom?.streamerData?.subscriber_badges,
              userChatroomInfo: chatroom?.userChatroomInfo,
              userStyle: useCosmeticsStore.getState().getUserStyle(user.data.username),
              cords: [0, 300],
            });

            messageSpan?.setAttribute?.('command.name', command);
            messageSpan?.addEvent?.('command_processed');
            endSpanOk(messageSpan);
            return;
          }
        }

        let res;

        // If we are replying to a message, add the original message to the metadata
        const currentReplyData = getReplyData();
        const isReply = Boolean(currentReplyData);
        messageSpan?.setAttribute?.('message.is_reply', isReply);
        messageSpan?.setAttribute?.('message.type', isReply ? 'reply' : 'regular');
        
        if (isReply) {
          // If replying to a reply, use the original message from the reply's metadata
          // Otherwise use the message we're directly replying to
          let originalMessage, originalSender;
          
          if (currentReplyData?.type === 'reply' && currentReplyData?.metadata) {
            // Replying to a reply - use the original message from the reply's metadata
            originalMessage = currentReplyData.metadata.original_message;
            originalSender = currentReplyData.metadata.original_sender;
          } else {
            // Replying to a regular message - use the message itself
            originalMessage = { id: currentReplyData.id, content: currentReplyData.content };
            originalSender = { username: currentReplyData.sender?.username };
          }

          const metadata = {
            original_message: originalMessage,
            original_sender: originalSender,
          };

          res = await sendReply(chatroomId, content, metadata, sendContext);
        } else {
          res = await sendMessage(chatroomId, content, sendContext);
        }

        const sendDuration = performance.now() - startTime;
        messageSpan?.setAttributes?.({
          'message.send_success': !!res,
          'message.send_duration_ms': sendDuration
        });

        if (res) {
          lastSentAtRef.current = Date.now();
          setSendBlock(null);
          rememberSentMessage(chatroomId, content);
          // DraftManager follows editor changes, not send completions: a newer draft may already exist.
          messageSpan?.addEvent?.('message_sent_success');
          endSpanOk(messageSpan);
        } else {
          messageSpan?.addEvent?.('message_send_failed');
          const failure = sendContext.failure || getChatSendFailure();
          noteSendBlock(failure.code);
          messageSpan?.setAttribute?.('error.type', failure.code);
          if (failure.status !== undefined) messageSpan?.setAttribute?.('http.response.status_code', failure.status);
          endSpanError(messageSpan, { message: failure.reason });
        }
      } catch (error) {
        console.error('Error sending message:', error);
        const failure = sendContext.failure || getChatSendFailure(error);
        noteSendBlock(failure.code);
        messageSpan?.addEvent?.('message_send_error', { 'error.type': failure.code });
        messageSpan?.setAttribute?.('error.type', failure.code);
        if (failure.status !== undefined) messageSpan?.setAttribute?.('http.response.status_code', failure.status);
        endSpanError(messageSpan, { message: failure.reason });
        throw error;
      }
    },
      [chatroomId, chatroom, sendMessage, sendReply, getReplyData, noteSendBlock],
    );

    return (
      <div className="chatInputWrapper">
        <div className="chatInputInfoBar">
          {/* One analytics prompt per window: only the main panel's composer shows it. */}
          {showTelemetryPrompt && composerId === MAIN_COMPOSER_ID && (
            <div className="chatTelemetryPrompt" role="alert">
              <IconButton
                kind="ghost"
                size="sm"
                label="Dismiss analytics prompt"
                align="top-end"
                className="chatTelemetryPromptDismiss"
                wrapperClasses="chatTelemetryPromptDismissSlot"
                onClick={handleDismissTelemetryPrompt}>
                <XIcon size={14} weight="bold" aria-hidden="true" />
              </IconButton>
              <div className="chatTelemetryPromptContent">
                <div className="chatTelemetryPromptText">
                  <strong>Help improve KickTalk</strong>
                  <span>Share anonymous usage analytics so we can spot bugs sooner and polish the chat experience.</span>
                </div>
                <div className="chatTelemetryPromptActions">
                  <Button
                    kind="secondary"
                    size="sm"
                    className="chatTelemetryPromptEnable"
                    onClick={handleEnableTelemetry}>
                    Share Analytics
                  </Button>
                </div>
              </div>
            </div>
          )}
          {settings?.chatrooms?.showInfoBar && (
            <InfoBar modes={chatModes} userChatroomInfo={chatroom?.userChatroomInfo} sendBlock={sendBlock} />
          )}
          <ReplyHandler 
            chatroomId={chatroomId} 
            getReplyData={getReplyData}
            clearReplyData={clearReplyData}
            allStvEmotes={allStvEmotes}
            settings={settings}
            chatroom={chatroom}
          />
          {threadStatus && (
            <div className="chatInfoBar" role="status">
              <span>{threadStatus}</span>
            </div>
          )}
        </div>
        <div className="chatInputContainer">
          {leading ??
            ((swiss && (
              <span className="swissPlatformIndicator" role="img" aria-label="Sending to Kick">
                <PlatformLogo platform="kick" size={16} />
              </span>
            )) ||
            (isConsole && (
              <span className="consoleChannelBadge" role="img" aria-label={`Sending to ${kickChannelName || "Kick"} on Kick`}>
                <span className="consoleChannelGlyph consoleChannelGlyph-kick" aria-hidden="true">
                  <PlatformLogo platform="kick" size={14} />
                </span>
                <span className="consoleChannelName">{kickChannelName}</span>
                <CaretDownIcon className="consoleChannelCaret" size={11} weight="fill" aria-hidden="true" />
              </span>
            )))}
          <LexicalComposer key={`composer-${chatroomId}`} initialConfig={initialConfig}>
            <div className="chatInputBox">
              <PlainTextPlugin
                contentEditable={
                  <div>
                    <ContentEditable
                      ref={chatInputRef}
                      className="chatInput"
                      enterKeyHint="send"
                      aria-placeholder={"Enter message..."}
                      placeholder={<div className="chatInputPlaceholder">{resolvedPlaceholder}</div>}
                      spellCheck={false}
                    />
                  </div>
                }
                ErrorBoundary={LexicalErrorBoundary}
              />
            </div>

            <div className={clsx("chatInputActions")}>
              {settings?.chatrooms?.showInfoBar && <ChatModeIndicator modes={chatModes} />}
              <LengthCounter />
              <EmoteHandler chatroomId={chatroomId} userChatroomInfo={chatroom?.userChatroomInfo} swiss={swiss} />
            </div>
            <KeyHandler
              chatroomId={chatroomId}
              allStvEmotes={allStvEmotes}
              onSendMessage={handleSendMessage}
              onSendThreadReply={replyThreadSessionId ? handleSendThreadReply : undefined}
              getReplyData={getReplyData}
              clearReplyData={clearReplyData}
              showSend={swiss ? "swiss" : isConsole ? "console" : isLiquidGlass ? "liquid-glass" : false}
            />
            <EmoteTransformer chatroomId={chatroomId} />
            {!replyThreadSessionId && (
              <>
                <DraftManager chatroomId={chatroomId} onDraftChange={onDraftChange} />
                <ReplyCapture
                  chatroomId={chatroomId}
                  composerId={composerId}
                  setReplyData={setReplyData}
                  chatInputRef={chatInputRef}
                />
              </>
            )}
            <HistoryPlugin />
            {autoFocus && <AutoFocusPlugin />}
          </LexicalComposer>
        </div>
      </div>
    );
  },
  (prev, next) =>
    prev.chatroomId === next.chatroomId &&
    prev.composerId === next.composerId &&
    prev.replyThreadSessionId === next.replyThreadSessionId &&
    prev.managedReply === next.managedReply &&
    prev.onReplyChange === next.onReplyChange &&
    prev.onDraftChange === next.onDraftChange &&
    prev.leading === next.leading &&
    prev.placeholder === next.placeholder &&
    prev.autoFocus === next.autoFocus &&
    prev.settings?.customTheme?.current === next.settings?.customTheme?.current &&
    prev.settings?.chatrooms?.showInfoBar === next.settings?.chatrooms?.showInfoBar &&
    prev.settings?.telemetry?.enabled === next.settings?.telemetry?.enabled,
);

export default ChatInput;
