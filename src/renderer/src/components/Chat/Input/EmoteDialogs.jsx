import { useRef, useEffect, useMemo } from "react";
import clsx from "clsx";
import { IconButton, Search } from "@carbon/react";
import KickLogoFull from "../../../assets/logos/kickLogoFull.svg?asset";
import { memo, useCallback, useState } from "react";
import STVLogo from "../../../assets/logos/stvLogo.svg?asset";
import { CaretDownIcon, GlobeIcon, LockIcon, SmileyIcon, UserIcon } from "@phosphor-icons/react";
import useClickOutside from "../../../utils/useClickOutside";
import KickLogoIcon from "../../../assets/logos/kickLogoIcon.svg?asset";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../Shared/Tooltip";
import ImageWithFallback from "../../Shared/ImageWithFallback";
import { useAccessibleKickEmotes } from "./useAccessibleKickEmotes";
import { useAllStvEmotes } from "../hooks/useAllStvEmotes";

import EmoteImage from "../../Cosmetics/EmoteImage";
const EmoteSection = ({ emotes, title, handleEmoteClick, type, allowSubscriberEmotes, userChatroomInfo }) => {
  const [isSectionOpen, setIsSectionOpen] = useState(true);
  const [visibleCount, setVisibleCount] = useState(20);
  const loadMoreTriggerRef = useRef(null);
  const observerRef = useRef(null);

  const loadMoreEmotes = () => {
    setVisibleCount((prev) => Math.min(prev + 20, emotes.length));
  };

  useEffect(() => {
    observerRef.current = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) {
          loadMoreEmotes();
        }
      },
      { threshold: 0.5, rootMargin: "20px" },
    );

    if (loadMoreTriggerRef.current) {
      observerRef.current.observe(loadMoreTriggerRef.current);
    }

    return () => {
      if (loadMoreTriggerRef.current) {
        observerRef.current.disconnect();
        observerRef.current = null;
      }
    };
  }, [loadMoreEmotes]);

  const canUseSubscriberEmotes =
    type !== "kick"
      ? true
      : typeof allowSubscriberEmotes === "boolean"
        ? allowSubscriberEmotes
        : Boolean(userChatroomInfo?.subscription);

  return (
    <div className={clsx("dialogBodySection", isSectionOpen && "opened")}>
      <div className="dialogRowHead">
        <span>{title}</span>
        <button onClick={() => setIsSectionOpen(!isSectionOpen)} className="dialogRowHeadBtn">
          <CaretDownIcon size={20} weight="bold" aria-label="Caret Down" />
        </button>
      </div>
      <div className="emoteItems">
        {emotes?.slice(0, visibleCount).map((emote, i) => (
          <Tooltip key={`${emote.id}-${emote.name}-${i}`} delayDuration={500}>
            <TooltipTrigger asChild>
              <button
                disabled={
                  type === "kick" &&
                  emote?.subscribers_only &&
                  (emote?.__allowUse === false || !canUseSubscriberEmotes)
                }
                onClick={() => handleEmoteClick(emote)}
                className={clsx(
                  "emoteItem",
                  emote?.subscribers_only &&
                    (emote?.__allowUse === false || !canUseSubscriberEmotes) &&
                    "emoteItemSubscriberOnly",
                )}>
                <EmoteImage
                  type={type === "kick" ? "kick" : "stv"}
                  id={emote.id}
                  file={emote.file}
                  alt={emote.name}
                  loading="lazy"
                  decoding="async"
                />

                {emote?.subscribers_only &&
                  (emote?.__allowUse === false || !canUseSubscriberEmotes) && (
                  <div className="emoteItemSubscriberLock">
                    <LockIcon size={16} weight="fill" aria-label="Subscriber" />
                  </div>
                )}
              </button>
            </TooltipTrigger>
            <TooltipContent>
              <p>{emote.name}</p>
            </TooltipContent>
          </Tooltip>
        ))}
        {visibleCount < emotes.length && <div ref={loadMoreTriggerRef} className="loadMoreTrigger" />}
      </div>
    </div>
  );
};

const SevenTVEmoteDialog = memo(
  ({ isDialogOpen, sevenTVEmotes, handleEmoteClick }) => {
    const [searchTerm, setSearchTerm] = useState("");
    const [currentSection, setCurrentSection] = useState(null);

    const searchResults = useMemo(() => {
      if (!sevenTVEmotes) return [];

      return sevenTVEmotes
        .map((emoteSection) => ({
          ...emoteSection,
          emotes: (emoteSection.emotes || []).filter((emote) => emote.name.toLowerCase().includes(searchTerm.toLowerCase())),
        }))
        .filter((section) => section.emotes && section.emotes.length > 0)
        .sort((a, b) => {
          // Sort order: channel (streamer) first, then global, then others
          const order = { channel: 0, global: 1 };
          const aOrder = order[a.type] ?? 2;
          const bOrder = order[b.type] ?? 2;
          return aOrder - bOrder;
        });
    }, [sevenTVEmotes, searchTerm]);

    // Compute a safe avatar URL for the channel section (if present)
    const channelSet = useMemo(() => sevenTVEmotes?.find((set) => set.type === "channel"), [sevenTVEmotes]);
    const channelAvatar = channelSet?.user?.avatar_url;
    const channelAvatarSrc = useMemo(() => {
      if (!channelAvatar) return STVLogo; // fallback to 7TV logo if missing
      // If it's a full URL or Twitch CDN URL, use as-is; otherwise, prefix https:
      if (channelAvatar.startsWith("http") || channelAvatar.includes("static-cdn.jtvnw.net")) return channelAvatar;
      return `https:${channelAvatar}`;
    }, [channelAvatar]);

    return (
      <>
        {isDialogOpen && (
          <div className={clsx("emoteDialog", isDialogOpen && "show")}>
            <div className={clsx("dialogHead", !searchResults?.length && "dialogHeadEmpty")}>
              <div className="dialogHeadTitle">
                <img src={STVLogo} height={20} alt="7TV Emotes" />
              </div>
              <div className="dialogHeadSearch">
                <Search
                  size="sm"
                  labelText="Search emotes..."
                  placeholder="Search emotes..."
                  onChange={(e) => setSearchTerm(e.target.value.trim())}
                  value={searchTerm}
                />
              </div>
              <div className="dialogHeadMenuItems">
                {sevenTVEmotes?.find((set) => set.type === "personal" && set?.emotes?.length > 0) && (
                  <IconButton
                    kind="ghost"
                    size="sm"
                    label="Personal Emotes"
                    align="bottom-end"
                    className="dialogHeadMenuItem"
                    isSelected={currentSection === "personal"}
                    onClick={() => setCurrentSection(currentSection === "personal" ? null : "personal")}>
                    <UserIcon size={24} weight="fill" aria-hidden="true" />
                  </IconButton>
                )}
                {sevenTVEmotes?.find((set) => set.type === "channel" && set?.emotes?.length > 0) && (
                  <IconButton
                    kind="ghost"
                    size="sm"
                    label="Channel Emotes"
                    align="bottom-end"
                    className="dialogHeadMenuItem"
                    isSelected={currentSection === "channel"}
                    onClick={() => setCurrentSection(currentSection === "channel" ? null : "channel")}>
                    <img src={channelAvatarSrc} height={24} width={24} alt="" />
                  </IconButton>
                )}
                {sevenTVEmotes?.find((set) => set.type === "global" && set?.emotes?.length > 0) && (
                  <IconButton
                    kind="ghost"
                    size="sm"
                    label="Global Emotes"
                    align="bottom-end"
                    className="dialogHeadMenuItem"
                    isSelected={currentSection === "global"}
                    onClick={() => setCurrentSection(currentSection === "global" ? null : "global")}>
                    <GlobeIcon size={24} weight="fill" aria-hidden="true" />
                  </IconButton>
                )}
              </div>
            </div>
            <div className="dialogBody">
              {!searchResults.length && searchTerm ? (
                <div className="dialogBodyEmpty">
                  <p>No 7TV Emotes found</p>
                </div>
              ) : (
                <>
                  {searchResults
                    ?.filter((emoteSection) => (currentSection ? emoteSection.type === currentSection : true))
                    ?.map((emoteSection, index) => {
                      return (
                        <EmoteSection
                          key={`${emoteSection?.setInfo?.name || "7tv_emotes"}-${index}`}
                          emotes={emoteSection.emotes}
                          title={`${emoteSection?.setInfo?.name || "7TV Emotes"} ${searchTerm ? `[${emoteSection.emotes.length} matches]` : ""}`}
                          type={"7tv"}
                          handleEmoteClick={handleEmoteClick}
                        />
                      );
                    })}
                </>
              )}
            </div>
          </div>
        )}
      </>
    );
  },
  (prev, next) => prev.sevenTVEmotes === next.sevenTVEmotes && prev.isDialogOpen === next.isDialogOpen,
);

const KickEmoteDialog = memo(
  ({ isDialogOpen, kickEmotes, handleEmoteClick, userChatroomInfo, chatroomId }) => {
    const [searchTerm, setSearchTerm] = useState("");
    const [currentSection, setCurrentSection] = useState(null);

    const searchResults = useMemo(() => {
      if (!kickEmotes) return [];

      return kickEmotes
        .map((emoteSection) => ({
          ...emoteSection,
          emotes: (emoteSection.emotes || []).filter((emote) =>
            emote.name.toLowerCase().includes(searchTerm.toLowerCase()),
          ),
        }))
        .filter((section) => section.emotes.length > 0);
    }, [kickEmotes, searchTerm]);

    const channelSections = useMemo(
      () => kickEmotes?.filter((section) => section.sectionKind === "channel") || [],
      [kickEmotes],
    );
    const globalSections = useMemo(
      () => kickEmotes?.filter((section) => section.sectionKind === "global") || [],
      [kickEmotes],
    );
    const emojiSections = useMemo(
      () => kickEmotes?.filter((section) => section.sectionKind === "emoji") || [],
      [kickEmotes],
    );

    return (
      <>
        {isDialogOpen && (
          <div className={clsx("emoteDialog", isDialogOpen && "show")}>
            <div className={clsx("dialogHead", !searchResults?.length && "dialogHeadEmpty")}>
              <div className="dialogHeadTitle">
                <img src={KickLogoFull} height={16} alt="Kick.com" />
              </div>
              <div className="dialogHeadSearch">
                <Search
                  size="sm"
                  labelText="Search..."
                  placeholder="Search..."
                  onChange={(e) => setSearchTerm(e.target.value.trim())}
                  value={searchTerm}
                />
              </div>
              <div className="dialogHeadMenuItems kickEmoteSections">
                {channelSections.map((section) => (
                  <button
                    key={section.sectionKey}
                    className="dialogHeadMenuItem"
                    aria-pressed={currentSection === section.sectionKey}
                    onClick={() =>
                      setCurrentSection(currentSection === section.sectionKey ? null : section.sectionKey)
                    }
                    title={section.sectionLabel || "Channel Emotes"}>
                    <ImageWithFallback
                      src={section?.user?.profile_pic}
                      assetRole="emote_channel_icon"
                      chatroomId={chatroomId}
                      height={24}
                      width={24}
                      alt={section.sectionLabel}
                      fallback={<UserIcon size={24} weight="fill" aria-label="Channel Emotes" />}
                    />
                  </button>
                ))}
                {globalSections.map((section) => (
                  <button
                    key={section.sectionKey}
                    className="dialogHeadMenuItem"
                    aria-pressed={currentSection === section.sectionKey}
                    onClick={() =>
                      setCurrentSection(currentSection === section.sectionKey ? null : section.sectionKey)
                    }
                    title={section.sectionLabel || "Global Emotes"}>
                    <GlobeIcon size={24} weight="fill" aria-label="Global Emotes" />
                  </button>
                ))}
                {emojiSections.map((section) => (
                  <button
                    key={section.sectionKey}
                    className="dialogHeadMenuItem"
                    aria-pressed={currentSection === section.sectionKey}
                    onClick={() =>
                      setCurrentSection(currentSection === section.sectionKey ? null : section.sectionKey)
                    }
                    title={section.sectionLabel || "Emojis"}>
                    <img src={KickLogoIcon} height={16} width={16} alt={section.sectionLabel || "Emojis"} />
                  </button>
                ))}
              </div>
            </div>

            <div className="dialogBody">
              {!searchResults.length && searchTerm ? (
                <div className="dialogBodyEmpty">
                  <p>No Kick Emotes found</p>
                </div>
              ) : (
                searchResults
                  ?.filter((emoteSection) => (currentSection ? emoteSection.sectionKey === currentSection : true))
                  ?.map((emoteSection, index) => (
                    <EmoteSection
                      key={emoteSection.sectionKey || `${emoteSection.sectionKind}-${index}`}
                      emotes={emoteSection.emotes}
                      title={`${emoteSection.sectionLabel || emoteSection.name || "Kick Emotes"} ${
                        searchTerm ? `[${emoteSection.emotes.length} matches]` : ""
                      }`}
                      type={"kick"}
                      handleEmoteClick={handleEmoteClick}
                      allowSubscriberEmotes={emoteSection.allowSubscriberEmotes}
                      userChatroomInfo={userChatroomInfo}
                    />
                  ))
              )}
            </div>
          </div>
        )}
      </>
    );
  },
  (prev, next) =>
    prev.kickEmotes === next.kickEmotes &&
    prev.isDialogOpen === next.isDialogOpen &&
    prev.chatroomId === next.chatroomId &&
    prev.userChatroomInfo === next.userChatroomInfo,
);

const EmoteDialogs = memo(
  ({ chatroomId, handleEmoteClick, userChatroomInfo, swiss }) => {
    const kickEmotes = useAccessibleKickEmotes(chatroomId);
    const allStvEmotes = useAllStvEmotes(chatroomId);

    const [activeDialog, setActiveDialog] = useState(null);
    const [currentHoverEmote, setCurrentHoverEmote] = useState({});

    const emoteDialogRef = useRef(null);
    useClickOutside(emoteDialogRef, () => setActiveDialog(null));

    const [randomEmotes, setRandomEmotes] = useState([]);

    // Initialize random emotes array once when kickEmotes changes
    useEffect(() => {
      if (swiss || !kickEmotes?.length) return;

      const newRandomEmotes = [];
      const globalSet = kickEmotes.find((set) => set.sectionKind === "emoji");
      if (!globalSet?.emotes?.length) return;

      for (let i = 0; i < 10; i++) {
        const randomEmoteIndex = Math.floor(Math.random() * globalSet.emotes.length);
        newRandomEmotes.push(globalSet.emotes[randomEmoteIndex]);
      }

      setRandomEmotes(newRandomEmotes);
      if (newRandomEmotes.length > 0) {
        setCurrentHoverEmote(newRandomEmotes[Math.floor(Math.random() * newRandomEmotes.length)]);
      }
    }, [kickEmotes, swiss]);

    const getRandomKickEmote = useCallback(() => {
      if (!randomEmotes.length) return;

      setCurrentHoverEmote(randomEmotes[Math.floor(Math.random() * randomEmotes.length)]);
    }, [randomEmotes]);

    return (
      <TooltipProvider>
        <div className="emoteDialogs" ref={emoteDialogRef}>
          <div className="chatEmoteBtns">
            <IconButton
              kind="ghost"
              size="sm"
              label="7TV Emotes"
              align="top-end"
              className="emoteBtn"
              isSelected={activeDialog === "7tv"}
              aria-expanded={activeDialog === "7tv"}
              onClick={() => setActiveDialog(activeDialog === "7tv" ? null : "7tv")}>
              <img src={STVLogo} height={24} width={24} alt="" />
            </IconButton>
            <IconButton
              kind="ghost"
              size="sm"
              label="Kick Emotes"
              align="top-end"
              className="emoteBtn kickEmoteButton"
              isSelected={activeDialog === "kick"}
              aria-expanded={activeDialog === "kick"}
              onMouseEnter={swiss ? undefined : getRandomKickEmote}
              onClick={() => setActiveDialog(activeDialog === "kick" ? null : "kick")}>
              {swiss ? (
                <SmileyIcon size={24} aria-hidden="true" />
              ) : (
                <EmoteImage
                  type="kick"
                  id={currentHoverEmote?.id || "1730762"}
                  className="kickEmote emote"
                  alt=""
                  loading="lazy"
                  fetchpriority="low"
                  decoding="async"
                />
              )}
            </IconButton>
          </div>

          <SevenTVEmoteDialog
            isDialogOpen={activeDialog === "7tv"}
            sevenTVEmotes={allStvEmotes}
            handleEmoteClick={handleEmoteClick}
          />
          <KickEmoteDialog
            isDialogOpen={activeDialog === "kick"}
            kickEmotes={kickEmotes}
            handleEmoteClick={handleEmoteClick}
            userChatroomInfo={userChatroomInfo}
            chatroomId={chatroomId}
          />
        </div>
      </TooltipProvider>
    );
  },
  (prev, next) => prev.chatroomId === next.chatroomId && prev.userChatroomInfo === next.userChatroomInfo && prev.swiss === next.swiss,
);

export default EmoteDialogs;
