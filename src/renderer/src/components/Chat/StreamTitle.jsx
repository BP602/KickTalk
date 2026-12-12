import { useLayoutEffect, useRef, useState } from "react";

// Pixels per second the title moves while scrolling toward its hidden end or back.
const SCROLL_SPEED = 40;
// Each pass is 70% movement; the rest is the pause at the ends (see @keyframes streamTitleScroll in ChatPage.scss).
const MOVING_SHARE = 0.7;
// Shortest movement per pass, so a few hidden pixels do not jitter back and forth.
const MIN_TRAVEL_SECONDS = 1.5;

// The live stream title in the chat header. When it is wider than its slot it scrolls to its end and back instead
// of ending in an ellipsis; a title that fits stays static.
const StreamTitle = ({ title }) => {
  const slotRef = useRef(null);
  const textRef = useRef(null);
  const [overflow, setOverflow] = useState(0);

  useLayoutEffect(() => {
    const slot = slotRef.current;
    const text = textRef.current;
    // offsetWidth is the laid-out width, unaffected by the scroll transform.
    const measure = () => setOverflow(Math.max(0, text.offsetWidth - slot.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [title]);

  // One pixel of rounding is not worth scrolling for.
  const scrolling = overflow > 1;
  const style = scrolling
    ? {
        "--stream-title-overflow": `${overflow}px`,
        "--stream-title-duration": `${Math.max(overflow / SCROLL_SPEED, MIN_TRAVEL_SECONDS) / MOVING_SHARE}s`,
      }
    : undefined;

  return (
    <span
      ref={slotRef}
      className={scrolling ? "chatStreamerLiveStatusTitle chatStreamerLiveStatusTitleScrolling" : "chatStreamerLiveStatusTitle"}
      style={style}>
      <span ref={textRef} className="chatStreamerLiveStatusTitleText">
        {title}
      </span>
    </span>
  );
};

export default StreamTitle;
