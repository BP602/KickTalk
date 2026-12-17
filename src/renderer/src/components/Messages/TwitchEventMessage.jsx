import { memo } from "react";
import {
  ClockUserIcon,
  EyeSlashIcon,
  FlagCheckeredIcon,
  GavelIcon,
  GiftIcon,
  HeartIcon,
  MegaphoneIcon,
  RecordIcon,
  ShieldWarningIcon,
  SparkleIcon,
  TargetIcon,
  TrainIcon,
  UserPlusIcon,
  VideoCameraIcon,
} from "@phosphor-icons/react";
import { TwitchFragments, twitchProfileUrl } from "./TwitchMessage";
import { messageRemovalNotice, moderationNoticeMode } from "../../utils/ChatUtils";

const SUB = "var(--text-success)";
const RAID = "#ff922b";
const GIFTS = new Set(["sub_gift", "community_sub_gift", "gift_paid_upgrade", "pay_it_forward"]);
// Twitch's announcement colors, by the first stop of each gradient.
const ANNOUNCEMENT_COLORS = { PRIMARY: "#9146ff", PURPLE: "#9146ff", BLUE: "#00d6d6", GREEN: "#00db84", ORANGE: "#ffb31a" };

const EVENT_STYLES = {
  reward: { color: "#9146ff", Icon: GiftIcon, label: "reward", weight: "fill" },
  goal_progress: { color: "#20c997", Icon: TargetIcon, label: "goal", weight: "fill" },
  hype_train: { color: "#9146ff", Icon: TrainIcon, label: "hype train", weight: "fill" },
  charity: { color: "#e64980", Icon: HeartIcon, label: "charity", weight: "fill" },
  ad_break: { color: "#4dabf7", Icon: VideoCameraIcon, label: "ad break", weight: "fill" },
  shoutout: { color: "#ff922b", Icon: MegaphoneIcon, label: "shoutout", weight: "fill" },
  automod: { color: "#ffc107", Icon: ShieldWarningIcon, label: "AutoMod", weight: "fill" },
};
const MOD_ICONS = {
  ban: GavelIcon,
  timeout: ClockUserIcon,
  unban: UserPlusIcon,
  untimeout: UserPlusIcon,
  messages_removed: GavelIcon,
  warn: GavelIcon,
};

function look(notice, action = notice.action) {
  if (notice.type === "moderation")
    return { color: "#ffc107", Icon: MOD_ICONS[action], weight: "fill", label: action.replaceAll("_", " ") };
  if (Object.hasOwn(EVENT_STYLES, notice.type)) return EVENT_STYLES[notice.type];
  if (notice.type === "stream_live") return { color: "#ff4757", Icon: RecordIcon, weight: "fill", label: "stream live" };
  if (notice.type === "stream_end") return { color: "#6c757d", Icon: EyeSlashIcon, weight: "fill", label: "stream end" };
  if (notice.type === "raid" || notice.type === "unraid") {
    return { color: RAID, Icon: FlagCheckeredIcon, weight: "fill", label: "raid" };
  }
  if (notice.type === "announcement") {
    const color = ANNOUNCEMENT_COLORS[String(notice.color || "").toUpperCase()] ?? ANNOUNCEMENT_COLORS.PRIMARY;
    return { color, Icon: MegaphoneIcon, weight: "fill", label: "announcement" };
  }
  if (GIFTS.has(notice.type)) return { color: SUB, Icon: GiftIcon, weight: "regular", label: "gift" };
  return { color: SUB, Icon: SparkleIcon, weight: "regular", label: notice.type.replace(/_/g, " ") };
}

const Name = ({ name, login }) => {
  const href = twitchProfileUrl(login);
  return href ? (
    <a className="supportEventUsername twitchUsername" href={href} target="_blank" rel="noopener noreferrer">
      {name}
    </a>
  ) : (
    <span className="supportEventReward">{name}</span>
  );
};

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The chatter's name as a whole word in Twitch's text ("5 raiders from Raider"), exact case first.
function findName(text, name) {
  if (!name) return null;
  const pattern = `(?<![\\p{L}\\p{N}_])${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`;
  return new RegExp(pattern, "u").exec(text) ?? new RegExp(pattern, "iu").exec(text);
}

// Twitch's own system text is the headline (it covers Prime, anonymous gifts, streaks...); the chatter's name in it
// becomes their profile link.
function Headline({ text, name, login }) {
  const match = findName(text, name);
  if (!match) return <span className="supportEventAction">{text}</span>;
  const end = match.index + match[0].length;
  return (
    <>
      {match.index > 0 && <span className="supportEventAction">{text.slice(0, match.index)}</span>}
      <Name name={match[0]} login={login} />
      <span className="supportEventAction">{text.slice(end)}</span>
    </>
  );
}

const TwitchEventMessage = memo(({ message, room, stvEmotes = null, showGifs, eventVisibility }) => {
  const { notice, sender } = message;
  const genericRemoval = notice.type === "moderation" && notice.action !== "messages_removed" &&
    moderationNoticeMode(eventVisibility, notice.action) === "removal";
  const { color, Icon, weight, label } = look(notice, genericRemoval ? "messages_removed" : notice.action);
  const style = {
    background: `linear-gradient(90deg, color-mix(in srgb, ${color} 20%, transparent), transparent 75%)`,
    borderLeft: `3px solid ${color}`,
  };
  const streamer = room?.displayName || room?.username || "";
  const recipients = notice.recipients?.length ? notice.recipients : null;
  // A notice's own system text already says what happened; the user's attached message is shown under it.
  const body = notice.system && notice.text ? { fragments: message.fragments, content: notice.text } : null;
  const source = notice.shared && message.sourceLogin;

  let headline;
  if (notice.type === "stream_live" || notice.type === "stream_end") {
    headline = (
      <>
        <Name name={streamer} login={room?.username} />
        <span className="supportEventAction">
          {notice.type === "stream_live" ? " is now " : " has ended the stream"}
        </span>
        {notice.type === "stream_live" && <span className="supportEventReward">live</span>}
        {notice.title && <span className="supportEventDescription">: {notice.title}</span>}
      </>
    );
  } else if (notice.type === "announcement" && !notice.system) {
    headline = (
      <>
        <span className="supportEventReward">Announcement</span>
        {sender?.displayName && (
          <>
            <span className="supportEventAction"> from </span>
            <Name name={sender.displayName} login={sender.username} />
          </>
        )}
      </>
    );
  } else if (genericRemoval) {
    headline = <span className="supportEventAction">{messageRemovalNotice(notice.targetUser)}</span>;
  } else {
    headline = <Headline text={notice.system || message.content} name={sender?.displayName} login={sender?.username} />;
  }

  return (
    <span className="supportEventMessage twitchEventMessage" data-notice-type={notice.type} style={style}>
      <span className="supportEventIcon" style={{ color }} aria-hidden>
        <Icon size={24} weight={weight} aria-label={label} />
      </span>
      <span className="supportEventContent">
        <span className="twitchEventHeadline">
          {source && <span className="twitchSharedSource">{source}</span>}
          {headline}
          {recipients && <span className="supportEventDescription"> To {recipients.join(", ")}</span>}
        </span>
        {(body || (notice.type === "announcement" && !notice.system)) && (
          <span className="twitchEventBody">
            <TwitchFragments message={body ?? message} stvEmotes={stvEmotes} showGifs={showGifs} />
          </span>
        )}
      </span>
    </span>
  );
});
TwitchEventMessage.displayName = "TwitchEventMessage";

export default TwitchEventMessage;
