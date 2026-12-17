import { memo, useCallback, useEffect, useState } from "react";
import { useNetworkEpoch } from "../../utils/networkRecovery";
import EmoteTooltip from "./EmoteTooltip";
import EmoteImage from "./EmoteImage";

// Progressive Loading Hook for Emotes
const useProgressiveEmoteLoading = () => {
  const [loadState, setLoadState] = useState('loading'); // loading, loaded, error
  const [showFallback, setShowFallback] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const epoch = useNetworkEpoch();

  // Back online: an emote that failed gets a fresh <img> (new key) so the browser requests it again.
  useEffect(() => {
    if (loadState !== 'error') return;
    setLoadState('loading');
    setShowFallback(false);
    setRetryKey((key) => key + 1);
  }, [epoch]);

  const handleImageLoad = useCallback(() => {
    setLoadState('loaded');
    setShowFallback(false);
  }, []);

  const handleImageError = useCallback(() => {
    setLoadState('error');
    setShowFallback(true);
  }, []);

  return {
    loadState,
    showFallback,
    retryKey,
    handleImageLoad,
    handleImageError
  };
};

const Emote = memo(({ emote, overlaidEmotes = [], scale = 1, type }) => {
  const { id, name, width, height } = emote;

  const [showEmoteInfo, setShowEmoteInfo] = useState(false);
  const [mousePos, setMousePos] = useState({ x: null, y: null });

  // Use progressive loading hook
  const {
    loadState,
    showFallback,
    retryKey,
    handleImageLoad,
    handleImageError
  } = useProgressiveEmoteLoading();

  // Optimize event handlers with useCallback
  const handleMouseEnter = useCallback((e) => {
    setMousePos({ x: e.clientX, y: e.clientY });
    setShowEmoteInfo(true);
  }, []);

  const handleMouseLeave = useCallback(() => {
    setShowEmoteInfo(false);
  }, []);

  const handleMouseMove = useCallback(
    (e) => {
      if (showEmoteInfo) {
        setMousePos({ x: e.clientX, y: e.clientY });
      }
    },
    [showEmoteInfo],
  );

  return (
    <>
      <EmoteTooltip
        type={type}
        showEmoteInfo={showEmoteInfo}
        mousePos={mousePos}
        emoteInfo={emote}
        overlaidEmotes={overlaidEmotes}
      />
      <div
        className="chatroomEmoteWrapper"
        // Height comes from --chat-emote-size; the ratio sets the width so wide 7TV emotes keep their shape.
        style={{ aspectRatio: type === "stv" && width && height ? `${width} / ${height}` : "1 / 1" }}>
        <div
          className={`chatroomEmote emote-progressive ${loadState}`}
          onMouseEnter={handleMouseEnter}
          onMouseLeave={handleMouseLeave}
          onMouseMove={handleMouseMove}>
          {showFallback || loadState === 'error' ? (
            // Fallback placeholder to prevent layout shift
            <div
              className={`emote-placeholder error`}
              title={`${name} (failed to load)`}
            >
              {name.slice(0, 2)}
            </div>
          ) : null}

          {/* Always render image but control visibility with CSS */}
          <EmoteImage
            key={retryKey}
            className={`${type === "stv" ? "stvEmote" : "kickEmote"} emote ${loadState}`}
            type={type}
            id={id}
            file={emote.file}
            responsive={type === "stv"}
            alt={name}
            loading="lazy"
            fetchpriority="low"
            decoding="async"
            onLoad={handleImageLoad}
            onError={handleImageError}
            style={{
              opacity: loadState === 'loaded' ? 1 : 0,
              transition: 'opacity 0.2s ease-in-out'
            }}
          />
        </div>

        {/* Overlaid zero-width emotes */}
        {overlaidEmotes.map((overlaidEmote) => (
          <div key={overlaidEmote.id} className="chatroomEmote zeroWidthEmote">
            <EmoteImage
              className={`${type === "stv" ? "stvEmote" : "kickEmote"} emote`}
              type={type}
              id={overlaidEmote.id}
              file={overlaidEmote.file}
              alt={` ${overlaidEmote.name}`}
              loading="lazy"
              decoding="async"
            />
          </div>
        ))}
      </div>
    </>
  );
});

export default Emote;
