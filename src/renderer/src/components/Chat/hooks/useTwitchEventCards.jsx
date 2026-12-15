import { useState } from "react";
import { IconButton } from "@carbon/react";
import { ChartBarHorizontalIcon, CoinsIcon } from "@phosphor-icons/react";
import Poll from "../Poll";
import Predictions from "../Predictions";

export function useTwitchEventCards(room, settings) {
  const [hiddenPoll, setHiddenPoll] = useState(null);
  const [hiddenPrediction, setHiddenPrediction] = useState(null);
  const visibility = settings?.chatrooms?.eventVisibility;
  const poll = visibility?.polls !== false ? room?.pollDetails : null;
  const prediction = visibility?.predictions !== false ? room?.predictionDetails : null;
  if (!poll && !prediction) return {};
  const pollKey = poll && `${room.id}/${poll.shownAt}`;
  const predictionKey = prediction && `${room.id}/${prediction.shownAt}`;
  const pollOpen = pollKey !== hiddenPoll;
  const predictionOpen = predictionKey !== hiddenPrediction;
  return {
    buttons: (
      <>
        {prediction && (
          <IconButton kind="ghost" size="sm" label="Twitch Prediction" align="bottom-end" className="predictionBtn chatMinorIconBtn"
            aria-pressed={predictionOpen} onClick={() => setHiddenPrediction(predictionOpen ? predictionKey : null)}>
            <CoinsIcon weight={predictionOpen ? "fill" : "regular"} size={14} aria-hidden="true" />
          </IconButton>
        )}
        {poll && (
          <IconButton kind="ghost" size="sm" label="Twitch Poll" align="bottom-end" className="pollBtn chatMinorIconBtn"
            aria-pressed={pollOpen} onClick={() => setHiddenPoll(pollOpen ? pollKey : null)}>
            <ChartBarHorizontalIcon weight={pollOpen ? "fill" : "regular"} size={14} aria-hidden="true" />
          </IconButton>
        )}
      </>
    ),
    cards: (
      <>
        {prediction && <Predictions key={predictionKey} predictionDetails={prediction} readOnly open={predictionOpen} onHide={() => setHiddenPrediction(predictionKey)} />}
        {poll && <Poll key={pollKey} pollDetails={poll} readOnly open={pollOpen} onHide={() => setHiddenPoll(pollKey)} />}
      </>
    ),
  };
}
