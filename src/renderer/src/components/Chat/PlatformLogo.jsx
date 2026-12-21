import { TwitchLogoIcon } from "@phosphor-icons/react";

export const PLATFORM_NAMES = { kick: "Kick", twitch: "Twitch" };

// A channel page on its platform: a Kick slug or a Twitch login.
export const channelUrl = (platform, channel) =>
  platform === "twitch"
    ? `https://www.twitch.tv/${encodeURIComponent(channel)}`
    : `https://kick.com/${encodeURIComponent(channel)}`;

// The Kick mark from assets/logos/kickLogoIcon.svg, inlined so it takes the current text color. The square viewBox
// insets the mark to ~78% of the box, the share phosphor's Twitch glyph fills, so both logos weigh the same.
const KickLogo = ({ size }) => (
  <svg width={size} height={size} viewBox="-100.5 -72.2 655 655" aria-hidden="true" focusable="false">
    <path
      fill="currentColor"
      fillRule="evenodd"
      d="M0,0h170.21v113.48h56.74v-56.74h56.74V0h170.21v170.21h-56.74v56.74h-56.74v56.74h56.74v56.74h56.74v170.21h-170.21v-56.74h-56.74v-56.74h-56.74v113.48H0V0Z"
    />
  </svg>
);

const PlatformLogo = ({ platform, size = 14, outlined = false }) => (
  <span className={`platformLogo platformLogo-${platform}`} aria-hidden="true">
    {platform === "twitch" ? <TwitchLogoIcon size={size} weight={outlined ? "bold" : "fill"} /> : <KickLogo size={size} />}
  </span>
);

export default PlatformLogo;
