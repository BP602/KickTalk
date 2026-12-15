import { memo, useEffect, useState } from "react";
import { clsx } from "clsx";
import { Button, IconButton, TextInput } from "@carbon/react";
import { CaretDownIcon, TrophyIcon, XIcon } from "@phosphor-icons/react";
import useChatStore from "../../providers/ChatProvider";

// Kick's bet limits.
const MIN_BET = 10;
const MAX_BET = 250_000;
// Each bet is broadcast; the re-read recovers updates missed while the realtime connection was down.
const REFRESH_MS = 30_000;

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const pointsLabel = (points) => `${compact.format(points)} ${points === 1 ? "point" : "points"}`;
const formatRemaining = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

// Kick predictions accept bets; Twitch updates are display-only.
const Predictions = memo(({ predictionDetails, chatroomId, slug, open, onHide, readOnly = false }) => {
  const refreshPrediction = useChatStore((state) => state.refreshPrediction);
  const recordPredictionVote = useChatStore((state) => state.recordPredictionVote);

  const [now, setNow] = useState(Date.now);
  const [expanded, setExpanded] = useState(true);
  const [selected, setSelected] = useState(null);
  const [amount, setAmount] = useState("");
  const [balance, setBalance] = useState(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState(null);

  const { prediction, userVote } = predictionDetails;
  const { title, outcomes, state, duration } = prediction;
  const endsAt = prediction.endsAt ?? (Date.parse(prediction.created_at) + duration * 1000);
  const Option = readOnly ? "div" : "button";
  const secondsLeft = state === "ACTIVE" ? Math.max(0, Math.ceil((endsAt - now) / 1000)) : 0;
  const betting = secondsLeft > 0;
  const resolved = state === "RESOLVED";
  const pick = userVote?.outcome_id ?? null;
  const chosen = pick ?? selected;

  useEffect(() => {
    if (!betting) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [betting]);

  useEffect(() => {
    if (readOnly || !slug || resolved) return undefined;
    const timer = setInterval(() => refreshPrediction(chatroomId, slug), REFRESH_MS);
    return () => clearInterval(timer);
  }, [chatroomId, slug, resolved, refreshPrediction, readOnly]);

  useEffect(() => {
    if (readOnly || !slug || !betting) return undefined;
    let current = true;
    window.app.kick
      .getChannelPoints(slug)
      .then((body) => {
        if (current && Number.isInteger(body?.data?.points)) setBalance(body.data.points);
      })
      // Without a balance the bet is still limited to Kick's maximum; Kick checks the balance itself.
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [slug, betting, readOnly]);

  const points = Number(amount);
  const maxBet = balance === null ? MAX_BET : Math.min(MAX_BET, balance);
  const amountValid = amount !== "" && Number.isInteger(points) && points >= MIN_BET && points <= maxBet;
  const canBet = !readOnly && betting && !pending && chosen !== null && amountValid;

  const submitBet = async () => {
    if (!canBet) return;
    setPending(true);
    setNotice(null);
    try {
      const body = await window.app.kick.getSubmitPredictionVote(slug, chosen, points);
      if (body === null) {
        setNotice("Sign in to predict.");
      } else {
        recordPredictionVote(chatroomId, body.data);
        setAmount("");
        setBalance((value) => (value === null ? null : value - points));
      }
    } catch {
      setNotice("Kick did not accept the prediction.");
      refreshPrediction(chatroomId, slug);
    } finally {
      setPending(false);
    }
  };

  const total = outcomes.reduce((sum, outcome) => sum + outcome.total_vote_amount, 0);
  const winner = resolved ? outcomes.find((outcome) => outcome.id === prediction.winning_outcome_id) : undefined;
  const finalStatus = state === "CANCELED" ? "Prediction canceled" : resolved ? "Prediction ended" : "Prediction locked";
  const status = betting
    ? `Prediction · ${formatRemaining(secondsLeft)} left · ${pointsLabel(total)}`
    : `${finalStatus} · ${pointsLabel(total)}`;

  let result = null;
  if (winner && userVote) {
    result = pick === winner.id
      ? `You won ${pointsLabel(Math.round(userVote.total_vote_amount * winner.return_rate))}.`
      : `You lost ${pointsLabel(userVote.total_vote_amount)}.`;
  }

  return (
    <div className={clsx("prediction", open && "open", expanded && "expanded")}>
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
            label={expanded ? "Collapse Prediction" : "Expand Prediction"}
            align="bottom-end"
            autoAlign
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>
            <CaretDownIcon size={14} weight="bold" aria-hidden="true" style={{ transform: expanded ? "rotate(180deg)" : "none" }} />
          </IconButton>
          <IconButton kind="ghost" className="chatMinorIconBtn" size="sm" label="Hide Prediction" align="bottom-end" autoAlign onClick={onHide}>
            <XIcon size={14} weight="bold" aria-hidden="true" />
          </IconButton>
        </div>
      </div>

      {betting && (
        <div className="pollTimer" aria-hidden="true">
          <span style={{ width: `${duration > 0 ? Math.min(100, (secondsLeft / duration) * 100) : 0}%` }} />
        </div>
      )}

      {expanded && (
        <>
          <div className="pollOptions">
            {outcomes.map((outcome) => {
              const share = total === 0 ? 0 : (outcome.total_vote_amount / total) * 100;
              const selectable = !readOnly && betting && pick === null && !pending;
              const isPick = pick === outcome.id;
              const isWinner = winner?.id === outcome.id;
              return (
                <Option
                  key={outcome.id}
                  {...(!readOnly && {
                    type: "button",
                    disabled: !selectable,
                    "aria-pressed": selectable ? selected === outcome.id : undefined,
                    onClick: () => setSelected(outcome.id),
                  })}
                  className={clsx(
                    "pollOption",
                    selectable && selected === outcome.id && "pollOptionSelected",
                    isPick && "pollOptionVoted",
                    isWinner && "pollOptionWon",
                  )}>
                  <div className="pollOptionBar">
                    <div className="pollOptionBarFill" style={{ width: `${share}%` }} />
                  </div>
                  <div className="pollOptionLabel">
                    <div className="pollOptionLabelContent">
                      <p>{outcome.title}</p>
                      {isPick && <span className="pollOptionTag">{`Your pick · ${compact.format(userVote.total_vote_amount)}`}</span>}
                      {isWinner && (
                        <span className="pollOptionTag pollOptionTagWon">
                          Won <TrophyIcon weight="fill" size={12} aria-hidden="true" />
                        </span>
                      )}
                    </div>
                    <span>
                      {`${compact.format(outcome.total_vote_amount)} · ${Math.round(share)}%`}
                      {Number.isFinite(outcome.return_rate) && ` · 1:${Number(outcome.return_rate.toFixed(1))}`}
                    </span>
                  </div>
                </Option>
              );
            })}
          </div>

          {!readOnly && betting && (
            <div className="pollFooter predictionBet">
              <TextInput
                id={`prediction-points-${chatroomId}`}
                labelText="Points"
                hideLabel
                size="sm"
                type="number"
                inputMode="numeric"
                min={MIN_BET}
                max={maxBet}
                placeholder="Points"
                autoComplete="off"
                value={amount}
                disabled={pending}
                onChange={(event) => setAmount(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") submitBet();
                }}
              />
              <Button kind="primary" size="sm" disabled={!canBet} onClick={submitBet}>
                {pick === null ? "Predict" : "Add points"}
              </Button>
              {balance !== null && !notice && <span>{`${pointsLabel(balance)} available`}</span>}
              {notice && <span className="pollNotice">{notice}</span>}
            </div>
          )}
          {result && (
            <div className="pollFooter">
              <span>{result}</span>
            </div>
          )}
        </>
      )}
    </div>
  );
});

export default Predictions;
