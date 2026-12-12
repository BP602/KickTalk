import { useEffect, useLayoutEffect, useRef, useState } from "react";

// A long title is low-priority information, so it mostly rests at its start and only occasionally glides slowly to
// its end and back. The rest at the start is at least 15 s and at least twice the time spent gliding, so even a very
// long title moves for at most a third of the cycle.
const MIN_REST_AT_START_MS = 15000;
const REST_AT_END_MS = 3000;
const GLIDE_PX_PER_SECOND = 20;
// Shortest glide, so a few hidden pixels do not twitch.
const MIN_GLIDE_MS = 2000;

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

// The live stream title in the chat header. A title that fits stays static. A wider one rests at its start, glides to
// its end, rests, and glides back; hovering the header cuts the rest at the start short. The slot fades the edges
// where text is hidden (ChatPage.scss). With reduced motion it stays static behind an ellipsis.
const StreamTitle = ({ title }) => {
  const slotRef = useRef(null);
  const textRef = useRef(null);
  const [overflow, setOverflow] = useState(0);

  useLayoutEffect(() => {
    const slot = slotRef.current;
    const text = textRef.current;
    // The text's laid-out width without the fade padding the scrolling class adds; the transform does not affect it.
    const measure = () => {
      const style = getComputedStyle(text);
      const width = text.offsetWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      setOverflow(Math.max(0, width - slot.clientWidth));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [title]);

  // One pixel of rounding is not worth scrolling for.
  const scrolling = overflow > 1;

  useEffect(() => {
    if (!scrolling) return undefined;
    const reducedMotion = window.matchMedia(REDUCED_MOTION);
    let animation = null;
    const start = () => {
      animation?.cancel();
      animation = null;
      if (reducedMotion.matches) return;
      // The padded text travels past both fades, so each rest position shows its first or last character in full.
      const fade = parseFloat(getComputedStyle(slotRef.current).getPropertyValue("--stream-title-fade"));
      const travel = overflow + 2 * fade;
      const glide = Math.max((travel / GLIDE_PX_PER_SECOND) * 1000, MIN_GLIDE_MS);
      const restAtStart = Math.max(MIN_REST_AT_START_MS, 4 * glide);
      const duration = restAtStart + glide + REST_AT_END_MS + glide;
      const at = ms => ms / duration;
      const home = "translateX(0)";
      const end = `translateX(${-travel}px)`;
      // Each keyframe's easing shapes the segment that follows it, so only the glides ease.
      animation = textRef.current.animate(
        [
          { offset: 0, transform: home },
          { offset: at(restAtStart), transform: home, easing: "ease-in-out" },
          { offset: at(restAtStart + glide), transform: end },
          { offset: at(restAtStart + glide + REST_AT_END_MS), transform: end, easing: "ease-in-out" },
          { offset: 1, transform: home },
        ],
        { duration, iterations: Infinity },
      );
    };
    // Hovering the header ends a rest at the start, so the next glide begins at once; a glide or the rest at the end
    // carries on, and the cycle resumes normally afterwards.
    const skipRestAtStart = () => {
      if (!animation) return;
      const { duration } = animation.effect.getComputedTiming();
      const restEnd = animation.effect.getKeyframes()[1].offset * duration;
      const intoCycle = animation.currentTime % duration;
      if (intoCycle < restEnd) animation.currentTime += restEnd - intoCycle;
    };
    const header = slotRef.current.closest(".chatStreamerInfo");
    start();
    reducedMotion.addEventListener("change", start);
    header?.addEventListener("mouseenter", skipRestAtStart);
    return () => {
      reducedMotion.removeEventListener("change", start);
      header?.removeEventListener("mouseenter", skipRestAtStart);
      animation?.cancel();
    };
  }, [scrolling, overflow]);

  return (
    <span
      ref={slotRef}
      className={scrolling ? "chatStreamerLiveStatusTitle chatStreamerLiveStatusTitleScrolling" : "chatStreamerLiveStatusTitle"}>
      <span ref={textRef} className="chatStreamerLiveStatusTitleText">
        {title}
      </span>
    </span>
  );
};

export default StreamTitle;
