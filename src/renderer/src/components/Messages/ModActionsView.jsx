import { useState, useCallback, useRef, useId } from "react";
import { Button } from "@carbon/react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../Shared/Tooltip";
import CarbonSlider from "../Shared/CarbonSlider";
import { GavelIcon, ClockUserIcon, UserPlusIcon } from "@phosphor-icons/react";
import { convertSecondsToHumanReadable } from "../../utils/ChatUtils";
import useClickOutside from "../../utils/useClickOutside";
import clsx from "clsx";

// The quick moderation buttons and timeout slider. The platform wrappers supply the target's `username`, the action
// runner `run(action, minutes)` and its `feedback`; `showFeedback` is off where the row shows the feedback itself.
const ModActionsView = ({ username, feedback, run, showFeedback = true }) => {
  const timeoutSliderRef = useRef(null);

  const [showTimeoutSlider, setShowTimeoutSlider] = useState(false);
  const [sliderValue, setSliderValue] = useState(20);
  const sliderId = useId();
  const pending = feedback?.phase === "pending";
  const disabled = pending || !username;

  const sliderToDuration = useCallback((value) => {
    const minDuration = 1; // 1 minute
    const maxDuration = 10080; // 7 days in minutes

    // Convert slider value
    const minLog = Math.log(minDuration);
    const maxLog = Math.log(maxDuration);
    const scale = (maxLog - minLog) / 100;

    // Get the raw minutes value
    const minutes = Math.round(Math.exp(minLog + scale * value));

    const days = minutes / (24 * 60);
    if (days >= 1) {
      return Math.round(days) * 24 * 60;
    }

    const hours = minutes / 60;
    if (hours >= 1) {
      return Math.round(hours) * 60;
    }

    return minutes;
  }, []);

  const handleTimeoutSlider = async () => {
    if (await run("timeout", sliderToDuration(sliderValue))) setShowTimeoutSlider(false);
  };

  // Close slider when clicking outside
  useClickOutside(timeoutSliderRef, () => setShowTimeoutSlider(false));

  const formatDuration = (value) => convertSecondsToHumanReadable(sliderToDuration(value) * 60);

  return (
    <>
      <TooltipProvider delayDuration={150} skipDelayDuration={0} disableHoverableContent>
        <div className="quickModTools">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                className={clsx("quickModToolsBtn", showTimeoutSlider && "active")}
                disabled={disabled}
                aria-label={pending && feedback.action === "unban" ? feedback.text : "Unban User"}
                onClick={() => void run("unban")}>
                <UserPlusIcon size={12} aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={5}>
              <p>Unban {username}</p>
            </TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                className={clsx("quickModToolsBtn", showTimeoutSlider && "active")}
                disabled={disabled}
                aria-label="Timeout Slider"
                onClick={() => setShowTimeoutSlider(true)}>
                <ClockUserIcon size={13} aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={5}>
              <p>Timeout Slider</p>
            </TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                className={clsx("quickModToolsBtn", showTimeoutSlider && "active")}
                disabled={disabled}
                aria-label={pending && feedback.action === "ban" ? feedback.text : "Ban User"}
                onClick={() => void run("ban")}>
                <GavelIcon weight="fill" size={12} aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={5}>
              <p>Ban {username}</p>
            </TooltipContent>
          </Tooltip>
        </div>
      </TooltipProvider>

      {showFeedback && feedback && (
        <span className="kickModerationFeedback" role={feedback.phase === "error" ? "alert" : "status"}>{feedback.text}</span>
      )}

      {showTimeoutSlider && (
        <div className="timeoutSlider" ref={timeoutSliderRef}>
          <div className="timeoutSliderDuration">
            <span>{formatDuration(sliderValue)}</span>
            <Button
              kind="secondary"
              size="sm"
              disabled={disabled}
              onClick={handleTimeoutSlider}>
              {pending && feedback.action === "timeout" ? feedback.text : "Confirm"}
            </Button>
          </div>
          <CarbonSlider
            id={`timeout-slider-${sliderId}`}
            className="timeoutCarbonSlider timeoutSliderInput"
            labelText="Timeout duration"
            hideLabel
            hideTextInput
            formatLabel={formatDuration}
            min={0}
            max={100}
            step={1}
            value={sliderValue}
            disabled={disabled}
            onChange={({ value }) => setSliderValue(value)}
          />
        </div>
      )}
    </>
  );
};

export default ModActionsView;
