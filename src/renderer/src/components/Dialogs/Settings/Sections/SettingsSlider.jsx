import { useState, useCallback, useEffect, useRef } from "react";
import CarbonSlider from "../../../Shared/CarbonSlider";
import { useDebounceCallback } from "../../../../utils/hooks";

// Keep dragging responsive without writing every intermediate value to disk.
const SettingsSlider = ({ id, label, value, min, max, step, disabled = false, showValue = true, onCommit }) => {
  const [current, setCurrent] = useState(value);
  const latest = useRef(value);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  const persist = useDebounceCallback(
    useCallback((next) => commitRef.current(next), []),
    300,
  );
  const decimals = (String(step).split(".")[1] || "").length;

  useEffect(() => {
    latest.current = value;
    setCurrent(value);
  }, [value]);

  return (
    <div className="settingsCarbonSlider">
      <CarbonSlider
        id={id}
        labelText={label}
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
      {showValue && <span className="settingsCarbonSliderValue">{current}</span>}
    </div>
  );
};

export default SettingsSlider;
