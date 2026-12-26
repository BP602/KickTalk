import { memo, useCallback, useRef, useState } from "react";
import { kickBadgeMap } from "@utils/constants";
import BadgeTooltip from "./BadgeTooltip";
import { useFirstFrame } from "./EmoteImage";
import { useSettings } from "../../providers/SettingsProvider";
import { useDocumentVisible, useElementVisible } from "../../utils/documentVisibility";
import { useNetworkEpoch } from "../../utils/networkRecovery";

// A badge whose image fails is hidden (no broken icon) until the next `online`, then tried again. No telemetry:
// an offline wake would fail every badge in view.
const useBadgeImageFailure = (src) => {
  const epoch = useNetworkEpoch();
  const [failed, setFailed] = useState(null);
  return [failed?.src === src && failed.epoch === epoch, () => setFailed({ src, epoch })];
};

const kickBadgeInfo = (badge, subscriberBadges) =>
  badge.type === "subscriber" ? kickBadgeMap[badge.type](badge, subscriberBadges) : kickBadgeMap[badge.type];

// Animated badges (7TV, Kick subscriber and KickTalk) follow the emote animation policy: the first frame is decoded
// through the shared cache when animation is off, the window is hidden or the badge is offscreen. Vector badges are
// already still and bypass the decoder.
const isDecodableBadgeSource = (src) =>
  typeof src === "string" && /^https?:\/\//i.test(src) && !/\.svg(?:[?#]|$)/i.test(src);

// Stills are shared with the hover card, which shows the badge at 48px.
const BADGE_STILL_SIZE = 48;

const useBadgeImageSource = (src, imageFailed) => {
  const { settings } = useSettings();
  const visible = useDocumentVisible();
  const imageRef = useRef(null);
  const onScreen = useElementVisible(imageRef, !imageFailed);
  const animate = settings?.general?.animateEmotes !== false && visible && onScreen;
  const decode = !animate && isDecodableBadgeSource(src);
  const frame = useFirstFrame(decode ? src : null, BADGE_STILL_SIZE);
  const failed = frame?.failed === true;
  const still = frame && !failed ? frame.src : null;

  // The last source loaded directly. A badge that was already animated keeps it while its still decodes (and if
  // that decode fails); a fresh static badge waits for the snapshot instead of briefly animating the original.
  const [directSrc, setDirectSrc] = useState(null);
  const handleLoad = useCallback(() => {
    if (!still && src) setDirectSrc(src);
  }, [still, src]);
  const direct = directSrc === src ? directSrc : null;
  const displaySrc = still ?? (decode ? (failed ? src : direct) : src);

  return { ref: imageRef, src: displaySrc ?? null, onLoad: handleLoad };
};

const Badge = memo(({ badge, subscriberBadges }) => {
  const [showBadgeInfo, setShowBadgeInfo] = useState(false);
  const [mousePos, setMousePos] = useState({ x: null, y: null });

  const badgeInfo = kickBadgeInfo(badge, subscriberBadges);
  const [imageFailed, onImageError] = useBadgeImageFailure(badgeInfo?.src);
  const image = useBadgeImageSource(badgeInfo?.src, imageFailed);

  if (!badgeInfo) return null;

  const handleMouseEnter = useCallback((e) => {
    setMousePos({ x: e.clientX, y: e.clientY });
    setShowBadgeInfo(true);
  }, []);

  const handleMouseLeave = useCallback(() => {
    setShowBadgeInfo(false);
  }, []);

  const handleMouseMove = useCallback(
    (e) => {
      if (showBadgeInfo) {
        setMousePos({ x: e.clientX, y: e.clientY });
      }
    },
    [showBadgeInfo],
  );

  if (imageFailed) return null;

  return (
    <div
      className="chatroomBadge"
      key={badge.type}
      onMouseMove={handleMouseMove}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}>
      <BadgeTooltip
        showBadgeInfo={showBadgeInfo}
        mousePos={mousePos}
        badgeInfo={{ ...badgeInfo, src: image.src || badgeInfo.src }}
      />
      <img
        ref={image.ref}
        key={badge.type}
        className="chatroomBadgeIcon"
        src={image.src}
        alt={badge.type}
        onLoad={image.onLoad}
        onError={onImageError}
      />
    </div>
  );
});

// Without the hover card (`tooltip={false}`): the chatters and user dialogs do not load the chat message styles the
// card needs, so they name the badge in a native tooltip instead.
const PlainBadge = memo(({ src, title }) => {
  const [imageFailed, onImageError] = useBadgeImageFailure(src);
  const image = useBadgeImageSource(src, imageFailed);
  if (imageFailed) return null;
  return (
    <div className="chatroomBadge">
      <img
        ref={image.ref}
        className="chatroomBadgeIcon"
        src={image.src}
        alt={title}
        title={title}
        onLoad={image.onLoad}
        onError={onImageError}
      />
    </div>
  );
});

const KickBadges = memo(({ badges, subscriberBadges = null, tooltip = true }) => {
  if (!badges?.length) return null;

  return badges.map((badge) => {
    if (tooltip) return <Badge key={badge.type} badge={badge} subscriberBadges={subscriberBadges} />;
    const badgeInfo = kickBadgeInfo(badge, subscriberBadges);
    return badgeInfo ? <PlainBadge key={badge.type} src={badgeInfo.src} title={badgeInfo.title} /> : null;
  });
});

const KickTalkBadge = memo(({ badge }) => {
  const [showBadgeInfo, setShowBadgeInfo] = useState(false);
  const [mousePos, setMousePos] = useState({ x: null, y: null });

  const handleMouseEnter = useCallback((e) => {
    setMousePos({ x: e.clientX, y: e.clientY });
    setShowBadgeInfo(true);
  }, []);

  const handleMouseLeave = useCallback(() => {
    setShowBadgeInfo(false);
  }, []);

  const handleMouseMove = useCallback(
    (e) => {
      if (showBadgeInfo) {
        setMousePos({ x: e.clientX, y: e.clientY });
      }
    },
    [showBadgeInfo],
  );

  const badgeUrl = `https://cdn.kicktalk.app/${badge.type}.webp`;
  const [imageFailed, onImageError] = useBadgeImageFailure(badgeUrl);
  const image = useBadgeImageSource(badgeUrl, imageFailed);

  if (imageFailed) return null;

  return (
    <div
      className="chatroomBadge"
      key={badge.type}
      onMouseMove={handleMouseMove}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}>
      <BadgeTooltip
        showBadgeInfo={showBadgeInfo}
        mousePos={mousePos}
        badgeInfo={{ ...badge, src: image.src || badgeUrl, owner: { username: "d9" }, platform: "KickTalk" }}
      />
      <img
        ref={image.ref}
        className="chatroomBadgeIcon"
        src={image.src}
        alt={badge.title}
        onLoad={image.onLoad}
        onError={onImageError}
      />
    </div>
  );
});

const KickTalkBadges = memo(
  ({ badges, tooltip = true }) =>
    badges.map((badge) =>
      tooltip ? (
        <KickTalkBadge key={badge.type} badge={badge} />
      ) : (
        <PlainBadge key={badge.type} src={`https://cdn.kicktalk.app/${badge.type}.webp`} title={badge.title} />
      ),
    ),
  (prevProps, nextProps) => prevProps.badges === nextProps.badges && prevProps.tooltip === nextProps.tooltip,
);

const StvBadge = memo(({ badge }) => {
  const [showBadgeInfo, setShowBadgeInfo] = useState(false);
  const [mousePos, setMousePos] = useState({ x: null, y: null });

  const handleMouseEnter = useCallback((e) => {
    setMousePos({ x: e.clientX, y: e.clientY });
    setShowBadgeInfo(true);
  }, []);

  const handleMouseLeave = useCallback(() => {
    setShowBadgeInfo(false);
  }, []);

  const handleMouseMove = useCallback(
    (e) => {
      if (showBadgeInfo) {
        setMousePos({ x: e.clientX, y: e.clientY });
      }
    },
    [showBadgeInfo],
  );

  const badgeUrl = badge.url;
  const [imageFailed, onImageError] = useBadgeImageFailure(badgeUrl);
  const image = useBadgeImageSource(badgeUrl, imageFailed);

  if (imageFailed) return null;

  return (
    <div
      className="chatroomBadge"
      key={badge.type}
      onMouseMove={handleMouseMove}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}>
      <BadgeTooltip
        showBadgeInfo={showBadgeInfo}
        mousePos={mousePos}
        badgeInfo={{ ...badge, src: image.src || badgeUrl, platform: "7TV" }}
      />
      <img
        ref={image.ref}
        className="chatroomBadgeIcon"
        src={image.src}
        alt={badge.title}
        onLoad={image.onLoad}
        onError={onImageError}
      />
    </div>
  );
});

const StvBadges = memo(({ badge, tooltip = true }) =>
  tooltip ? <StvBadge badge={badge} /> : <PlainBadge src={badge.url} title={badge.title} />,
);

export { KickBadges, KickTalkBadges, StvBadges };
