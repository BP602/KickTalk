import { memo, useCallback, useState } from "react";
import { kickBadgeMap } from "@utils/constants";
import BadgeTooltip from "./BadgeTooltip";

const kickBadgeInfo = (badge, subscriberBadges) =>
  badge.type === "subscriber" ? kickBadgeMap[badge.type](badge, subscriberBadges) : kickBadgeMap[badge.type];

const Badge = memo(({ badge, subscriberBadges }) => {
  const [showBadgeInfo, setShowBadgeInfo] = useState(false);
  const [mousePos, setMousePos] = useState({ x: null, y: null });

  const badgeInfo = kickBadgeInfo(badge, subscriberBadges);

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

  return (
    <div
      className="chatroomBadge"
      key={badge.type}
      onMouseMove={handleMouseMove}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}>
      <BadgeTooltip showBadgeInfo={showBadgeInfo} mousePos={mousePos} badgeInfo={badgeInfo} />
      <img key={badge.type} className="chatroomBadgeIcon" src={badgeInfo.src} alt={badge.type} />
    </div>
  );
});

// Without the hover card (`tooltip={false}`): the chatters and user dialogs do not load the chat message styles the
// card needs, so they name the badge in a native tooltip instead.
const PlainBadge = memo(({ src, title }) => (
  <div className="chatroomBadge">
    <img className="chatroomBadgeIcon" src={src} alt={title} title={title} />
  </div>
));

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
        badgeInfo={{ ...badge, src: badgeUrl, owner: { username: "d9" }, platform: "KickTalk" }}
      />
      <img className="chatroomBadgeIcon" src={badgeUrl} alt={badge.title} />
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

  return (
    <div
      className="chatroomBadge"
      key={badge.type}
      onMouseMove={handleMouseMove}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}>
      <BadgeTooltip showBadgeInfo={showBadgeInfo} mousePos={mousePos} badgeInfo={{ ...badge, src: badgeUrl, platform: "7TV" }} />
      <img className="chatroomBadgeIcon" src={badgeUrl} alt={badge.title} />
    </div>
  );
});

const StvBadges = memo(({ badge, tooltip = true }) =>
  tooltip ? <StvBadge badge={badge} /> : <PlainBadge src={badge.url} title={badge.title} />,
);

export { KickBadges, KickTalkBadges, StvBadges };
