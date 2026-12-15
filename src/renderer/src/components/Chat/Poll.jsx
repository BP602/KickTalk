import { memo, useEffect, useState } from "react";
import { clsx } from "clsx";
import { Button, IconButton } from "@carbon/react";
import { CaretDownIcon, TrashIcon, TrophyIcon, XIcon } from "@phosphor-icons/react";
import useChatStore from "../../providers/ChatProvider";

// Kick broadcasts a poll when it starts; the counts are re-read from the poll endpoint while it runs.
const REFRESH_MS = 5_000;

const formatRemaining = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
const votesLabel = (votes) => `${votes.toLocaleString()} ${votes === 1 ? "vote" : "votes"}`;

// Kick polls are interactive; Twitch counts and results arrive over EventSub.
const Poll = memo(({ pollDetails, chatroomId, slug, canVote, canModerate, open, onHide, readOnly = false }) => {
  const refreshPoll = useChatStore((state) => state.refreshPoll);
  const markPollVoted = useChatStore((state) => state.markPollVoted);
  const handlePollDelete = useChatStore((state) => state.handlePollDelete);

  const [now, setNow] = useState(Date.now);
  const [expanded, setExpanded] = useState(true);
  const [selected, setSelected] = useState(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState(null);

  const { title, options, duration, endsAt, has_voted: hasVoted, voted_option_id: votedOptionId } = pollDetails;
  const secondsLeft = pollDetails.finished ? 0 : Math.max(0, Math.ceil((endsAt - now) / 1000));
  const ended = secondsLeft === 0;
  const votable = !readOnly && canVote && !hasVoted && !ended && !pending;
  const Option = readOnly ? "div" : "button";

  useEffect(() => {
    if (ended) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ended]);

  // Running: refresh the counts periodically. Ended: fetch the final counts once.
  useEffect(() => {
    if (readOnly || !slug) return undefined;
    if (ended) {
      refreshPoll(chatroomId, slug);
      return undefined;
    }
    const timer = setInterval(() => refreshPoll(chatroomId, slug), REFRESH_MS);
    return () => clearInterval(timer);
  }, [chatroomId, slug, ended, refreshPoll, readOnly]);

  const submitVote = async () => {
    if (!votable || selected === null) return;
    setPending(true);
    setNotice(null);
    try {
      const response = await window.app.kick.getSubmitPollVote(slug, selected);
      if (response === null) setNotice("Sign in to vote.");
      else markPollVoted(chatroomId, selected);
    } catch {
      setNotice("Kick did not accept the vote.");
      // Picks up a vote Kick already has for this account.
      refreshPoll(chatroomId, slug);
    } finally {
      setPending(false);
    }
  };

  const deletePoll = async () => {
    setPending(true);
    setNotice(null);
    try {
      const status = await window.app.kick.getDeletePoll(slug);
      if (status === null) setNotice("Sign in to delete the poll.");
      else handlePollDelete(chatroomId);
    } catch {
      setNotice("Kick did not delete the poll.");
    } finally {
      setPending(false);
    }
  };

  const totalVotes = options.reduce((sum, option) => sum + option.votes, 0);
  const maxVotes = Math.max(0, ...options.map((option) => option.votes));
  const status = ended
    ? `Poll ended · ${votesLabel(totalVotes)}`
    : `Poll · ${formatRemaining(secondsLeft)} left · ${votesLabel(totalVotes)}`;

  return (
    <div className={clsx("poll", open && "open", expanded && "expanded")}>
      <div className="pollHeader">
        <div className="pollHeaderInfo">
          <h4>{readOnly && "Twitch "}{status}</h4>
          <span>{title}</span>
        </div>
        <div className="pollActions">
          <IconButton
            kind="ghost"
            className="chatMinorIconBtn"
            size="sm"
            label={expanded ? "Collapse Poll" : "Expand Poll"}
            align="bottom-end"
            autoAlign
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>
            <CaretDownIcon size={14} weight="bold" aria-hidden="true" style={{ transform: expanded ? "rotate(180deg)" : "none" }} />
          </IconButton>
          {!readOnly && canModerate && !ended && (
            <IconButton
              kind="ghost"
              className="chatMinorIconBtn"
              size="sm"
              label="Delete Poll"
              align="bottom-end"
              autoAlign
              disabled={pending}
              onClick={deletePoll}>
              <TrashIcon size={14} weight="fill" aria-hidden="true" />
            </IconButton>
          )}
          <IconButton kind="ghost" className="chatMinorIconBtn" size="sm" label="Hide Poll" align="bottom-end" autoAlign onClick={onHide}>
            <XIcon size={14} weight="bold" aria-hidden="true" />
          </IconButton>
        </div>
      </div>

      {!ended && (
        <div className="pollTimer" aria-hidden="true">
          <span style={{ width: `${duration > 0 ? Math.min(100, (secondsLeft / duration) * 100) : 0}%` }} />
        </div>
      )}

      {expanded && (
        <>
          <div className="pollOptions">
            {options.map((option) => {
              const percentage = totalVotes === 0 ? 0 : (option.votes / totalVotes) * 100;
              const isVoted = hasVoted && votedOptionId === option.id;
              const isWinner = ended && maxVotes > 0 && option.votes === maxVotes;
              return (
                <Option
                  key={option.id}
                  {...(!readOnly && {
                    type: "button",
                    disabled: !votable,
                    "aria-pressed": votable ? selected === option.id : undefined,
                    onClick: () => setSelected(option.id),
                  })}
                  className={clsx(
                    "pollOption",
                    votable && selected === option.id && "pollOptionSelected",
                    isVoted && "pollOptionVoted",
                    isWinner && "pollOptionWon",
                  )}>
                  <div className="pollOptionBar">
                    <div className="pollOptionBarFill" style={{ width: `${percentage}%` }} />
                  </div>
                  <div className="pollOptionLabel">
                    <div className="pollOptionLabelContent">
                      <p>{option.label}</p>
                      {isVoted && <span className="pollOptionTag">Voted</span>}
                      {isWinner && (
                        <span className="pollOptionTag pollOptionTagWon">
                          Won <TrophyIcon weight="fill" size={12} aria-hidden="true" />
                        </span>
                      )}
                    </div>
                    <span>{`${votesLabel(option.votes)} · ${Math.round(percentage)}%`}</span>
                  </div>
                </Option>
              );
            })}
          </div>

          {!readOnly && (notice || (!ended && !hasVoted)) && (
            <div className="pollFooter">
              {!ended && !hasVoted && canVote && (
                <Button kind="primary" size="sm" disabled={!votable || selected === null} onClick={submitVote}>
                  Vote
                </Button>
              )}
              {!ended && !hasVoted && !canVote && <span>Sign in to vote.</span>}
              {notice && <span className="pollNotice">{notice}</span>}
            </div>
          )}
        </>
      )}
    </div>
  );
});

export default Poll;
