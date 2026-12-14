import { useState, useCallback, useEffect, useRef } from "react";
import CarbonSlider from "../../../Shared/CarbonSlider";
import { useDebounceCallback } from "../../../../utils/hooks";

// Keep dragging responsive without writing every intermediate value to disk.
// `defaultValue` places the track tick at the setting's default; without it no tick is drawn.
const SettingsSlider = ({ id, label, value, min, max, step, defaultValue, disabled = false, showValue = true, formatLabel, onCommit }) => {
  const [current, setCurrent] = useState(value);
  const latest = useRef(value);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  const persist = useDebounceCallback(
    useCallback((next) => commitRef.current(next), []),
    300,
  );
  const decimals = (String(step).split(".")[1] || "").length;
  const hasDefault = Number.isFinite(defaultValue) && max > min;
  const defaultOffset = hasDefault ? `${(Math.min(max, Math.max(min, defaultValue)) - min) / (max - min) * 100}%` : undefined;

  useEffect(() => {
    latest.current = value;
    setCurrent(value);
  }, [value]);

  return (
    <div
      className={`settingsCarbonSlider${hasDefault ? " hasDefault" : ""}${formatLabel ? " namedValues" : ""}`}
      style={hasDefault ? { "--slider-default": defaultOffset } : undefined}>
      <CarbonSlider
        id={id}
        labelText={label}
        formatLabel={formatLabel}
        hideLabel
        hideTextInput
        className="settingsCarbonControl"
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={current}
        onChange={({ value: raw }) => {
          const next = Number(Number(raw).toFixed(decimals));
          if (!Number.isFinite(next) || next === latest.current) return;
          latest.current = next;
          setCurrent(next);
          persist(next);
        }}
      />
      {showValue && <span className="settingsCarbonSliderValue">{formatLabel ? formatLabel(current) : current}</span>}
    </div>
  );
};

export default SettingsSlider;
