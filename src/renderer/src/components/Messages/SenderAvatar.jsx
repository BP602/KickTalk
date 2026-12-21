import { memo, useMemo } from "react";
import ImageWithFallback from "../Shared/ImageWithFallback";

const hashString = (value) => {
  let hash = 0;
  for (let index = 0; index < value.length; index++) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
};

const PALETTES = [
  ["#5b8cff", "#3459d6"],
  ["#a855f7", "#6d28d9"],
  ["#ec4899", "#be185d"],
  ["#f97316", "#c2410c"],
  ["#10b981", "#047857"],
  ["#06b6d4", "#0369a1"],
  ["#6366f1", "#4338ca"],
  ["#eab308", "#a16207"],
];

const initialsFor = (name = "") => {
  const cleaned = name.replace(/^[^a-zA-Z0-9]+/, "").trim();
  if (!cleaned) return "?";
  const parts = cleaned.split(/[\s_-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return cleaned.slice(0, 2).toUpperCase();
};

const SenderAvatar = memo(({ src, username = "", color }) => {
  const { initials, bg } = useMemo(() => {
    const hash = hashString(username.toLowerCase());
    const [from, to] = PALETTES[hash % PALETTES.length];
    const start = color || from;
    return {
      initials: initialsFor(username),
      bg: `linear-gradient(145deg, ${start} 0%, ${to} 100%)`,
    };
  }, [username, color]);

  const fallback = (
    <span className="lgSenderAvatar lgSenderAvatarFallback" style={{ background: bg }} aria-hidden="true">
      {initials}
    </span>
  );

  if (!src) return fallback;

  return (
    <ImageWithFallback
      className="lgSenderAvatar"
      src={src}
      alt=""
      aria-hidden="true"
      fallback={fallback}
    />
  );
});

SenderAvatar.displayName = "SenderAvatar";

export default SenderAvatar;
