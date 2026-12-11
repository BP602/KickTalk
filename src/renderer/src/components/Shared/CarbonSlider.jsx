import { Slider } from "@carbon/react";

// Carbon handles arrows itself, but does not support the range and page keys.
export default function CarbonSlider({ min, max, step, value, disabled, onChange, ...props }) {
  const handleRangeKey = (event) => {
    if (disabled || event.target.getAttribute("role") !== "slider") return;

    let next;
    switch (event.key) {
      case "Home": next = min; break;
      case "End": next = max; break;
      case "PageUp": next = Math.min(max, value + 10 * step); break;
      case "PageDown": next = Math.max(min, value - 10 * step); break;
      default: return;
    }

    event.preventDefault();
    if (next !== value) onChange({ value: next });
  };

  return (
    <Slider
      {...props}
      min={min}
      max={max}
      step={step}
      stepMultiplier={10}
      value={value}
      disabled={disabled}
      onChange={onChange}
      onKeyDownCapture={handleRangeKey}
    />
  );
}
