import { memo } from "react";
import { IconButton } from "@carbon/react";
import { FingerprintIcon, HourglassIcon, SmileyIcon, StarIcon, TimerIcon, UserCheckIcon } from "@phosphor-icons/react";
import { getActiveChatModes } from "./chatModes";

// Glyph priority: the mode most likely to stop a send wins, so slow mode always shows the timer.
const MODE_ICONS = [
  ["slow", TimerIcon],
  ["followers", UserCheckIcon],
  ["subscribers", StarIcon],
  ["emotes", SmileyIcon],
  ["accountAge", HourglassIcon],
  ["unique", FingerprintIcon],
];

// Passive room restrictions shown beside the emote pickers; details live in the tooltip.
const ChatModeIndicator = memo(({ modes }) => {
  const active = getActiveChatModes(modes);
  if (!active.length) return null;
  const Icon = MODE_ICONS.find(([key]) => active.some((mode) => mode.key === key))[1];

  return (
    <IconButton
      kind="ghost"
      size="sm"
      align="top-end"
      enterDelayMs={0}
      leaveDelayMs={0}
      closeOnActivation={false}
      className="chatModeIndicator"
      wrapperClasses="chatModeIndicatorSlot"
      label={
        <span className="chatModeIndicatorTooltip">
          {active.map(({ key, label }) => (
            <span key={key}>{label}</span>
          ))}
        </span>
      }>
      <Icon size={14} aria-hidden="true" />
    </IconButton>
  );
});

export default ChatModeIndicator;
