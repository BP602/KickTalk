import { ArrowElbowDownLeftIcon, ArrowUpIcon } from "@phosphor-icons/react";

// `theme` is the theme id that shows the button; each skin has its own class and content. Other themes render nothing.
export default function SendButton({ theme, ...props }) {
  switch (theme) {
    case "liquid-glass":
      return (
        <button className="lgSendButton" {...props}>
          <ArrowUpIcon size={18} weight="bold" aria-hidden="true" />
        </button>
      );
    case "console":
      return (
        <button className="consoleSend" {...props}>
          SEND
        </button>
      );
    case "swiss":
      return (
        <button className="swissSend" {...props}>
          <ArrowElbowDownLeftIcon size={40} aria-hidden="true" />
        </button>
      );
    default:
      return null;
  }
}
