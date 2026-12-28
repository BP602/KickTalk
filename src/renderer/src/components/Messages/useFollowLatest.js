import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

// Frames to keep holding the end of the list after its rows or its size last changed.
const SETTLE_FRAMES = 10;
// A wheel notch or key press keeps scrolling smoothly for a while after its event.
const INPUT_MS = 500;
// How long a requested jump to the newest row may finish although the list is held, e.g. for a pointer over a message.
const JUMP_MS = 500;
// A list this far above its end hides about two messages. It is looked at again before that counts as a failure.
const SHORT_PX = 100;
const SHORT_RECHECK_MS = 1000;
// Keys that scroll the list even while the focus is outside it, as after a click on plain text.
const SCROLL_KEYS = new Set(["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " ", "Tab"]);

/**
 * Keeps a chat list at its newest row while `paused` is false. The one owner of following.
 *
 * The list is moved to its end when its rows, content height or own height change, after layout and before paint, and
 * is held there for a few frames. While Virtuoso replaces estimated row heights with measured ones it also moves the
 * list itself, and the browser clamps the position whenever the content is briefly shorter. Neither has to change the
 * final size, and either can look like a reader scrolling up; `settling` tells them apart.
 *
 * Virtuoso's followOutput is not used: it ignores batches that replace as many rows as they add, which is every batch
 * once history is full, and its delayed retries can pull back a reader who just scrolled up.
 */
export default function useFollowLatest(containerRef, rows, paused) {
  const following = useRef(!paused);
  const frame = useRef(0);
  const framesLeft = useRef(0);
  const inputAt = useRef(-Infinity);
  const draggingScrollbar = useRef(false);
  const held = useRef(paused);
  const jumpEnds = useRef(0);
  // For telemetry only: when the list was last put at its end, and what the reader did with it since.
  const pinnedAt = useRef(-Infinity);
  const readerAt = useRef(-Infinity);
  const readerHolds = useRef(false);
  const recheck = useRef(0);

  const pinToLatest = useCallback(() => {
    const scroller = containerRef.current?.querySelector(
      ".chatMessageScroller",
    );
    if (!scroller) return;
    scroller.scrollTop = scroller.scrollHeight;
    pinnedAt.current = performance.now();
  }, [containerRef]);

  const readerScrolling = useCallback(
    () =>
      draggingScrollbar.current ||
      performance.now() - inputAt.current < INPUT_MS,
    [],
  );

  const hold = useCallback(() => {
    if (!following.current) return;
    framesLeft.current = SETTLE_FRAMES;
    if (frame.current) return;
    const settle = () => {
      frame.current = 0;
      if (jumpEnds.current && (framesLeft.current <= 0 || performance.now() > jumpEnds.current)) {
        jumpEnds.current = 0;
        following.current = !held.current;
      }
      if (!following.current) framesLeft.current = 0;
      if (framesLeft.current <= 0) return;
      // A reader on the way up gets to leave; if they stop short, the list goes back to its end afterwards.
      if (!readerScrolling()) {
        framesLeft.current -= 1;
        pinToLatest();
      }
      frame.current = requestAnimationFrame(settle);
    };
    frame.current = requestAnimationFrame(settle);
  }, [pinToLatest, readerScrolling]);

  // Takes effect at once. Waiting for the next render would let rows mounted by a reader's scroll pull them back.
  const setFollowing = useCallback((value) => {
    following.current = value;
    if (!value) jumpEnds.current = 0;
  }, []);

  // For a list that was held: rows that waited meanwhile are still to be mounted and measured.
  const catchUp = useCallback(() => {
    pinToLatest();
    hold();
  }, [hold, pinToLatest]);

  // The reader asked for the newest row. The pointer often ends up over a message, which must not stop the list halfway.
  const jumpToLatest = useCallback(() => {
    following.current = true;
    inputAt.current = -Infinity;
    readerAt.current = -Infinity;
    readerHolds.current = false;
    jumpEnds.current = performance.now() + JUMP_MS;
    catchUp();
  }, [catchUp]);

  // True while a move of the list is its own doing rather than the reader's.
  const settling = useCallback(
    () => framesLeft.current > 0 && !readerScrolling(),
    [readerScrolling],
  );

  // Whether the reader may have moved the list since it was last at its end.
  const readerMoved = useCallback(
    () => readerHolds.current || readerAt.current >= pinnedAt.current,
    [],
  );

  // Calls `report` with the distance if a list that should be following still rests short of its end in a moment. Meant
  // for a scroll that already looks wrong, so following normally costs no timer and no layout read.
  const recheckEnd = useCallback(
    (distance, report) => {
      if (distance < SHORT_PX || recheck.current || !following.current) return;
      recheck.current = setTimeout(() => {
        recheck.current = 0;
        const scroller = containerRef.current?.querySelector(
          ".chatMessageScroller",
        );
        if (!scroller || !following.current || framesLeft.current > 0 || readerMoved()) return;
        const left = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        if (left >= SHORT_PX) report(left);
      }, SHORT_RECHECK_MS);
    },
    [containerRef, readerMoved],
  );

  useLayoutEffect(() => {
    held.current = paused;
    if (!jumpEnds.current) following.current = !paused;
  }, [paused]);

  useLayoutEffect(hold, [hold, rows]);

  useEffect(() => {
    const scroller = containerRef.current?.querySelector(
      ".chatMessageScroller",
    );
    if (!scroller) return;
    const input = () => {
      inputAt.current = readerAt.current = performance.now();
    };
    let autoscroll = false;
    const scrollKey = (event) => {
      if (SCROLL_KEYS.has(event.key)) readerAt.current = performance.now();
    };
    // A press on the scroller itself, not on a row, is on its scrollbar. No event follows until the button is up again.
    const press = (event) => {
      input();
      draggingScrollbar.current = event.target === scroller;
      readerHolds.current = true;
      // On Windows a middle click starts scrolling that goes on without the button.
      autoscroll = event.button === 1 && !event.target.closest("a, button");
    };
    const release = (event) => {
      if (event.buttons) return;
      draggingScrollbar.current = false;
      if (!readerHolds.current || autoscroll) return;
      readerHolds.current = false;
      readerAt.current = performance.now();
    };
    const window = scroller.ownerDocument.defaultView;
    const passive = { passive: true };
    for (const type of ["wheel", "touchmove", "keydown"])
      scroller.addEventListener(type, input, passive);
    scroller.addEventListener("pointerdown", press);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointermove", release, true);
    window.addEventListener("keydown", scrollKey, true);

    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (following.current && !readerScrolling()) pinToLatest();
            hold();
          });
    observer?.observe(scroller);
    // Virtuoso's header, rows and footer. The space reserved for unmounted rows is padding, hence the border box.
    for (const part of scroller.firstElementChild?.children ?? [])
      observer?.observe(part, { box: "border-box" });

    return () => {
      for (const type of ["wheel", "touchmove", "keydown"])
        scroller.removeEventListener(type, input, passive);
      scroller.removeEventListener("pointerdown", press);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointermove", release, true);
      window.removeEventListener("keydown", scrollKey, true);
      clearTimeout(recheck.current);
      recheck.current = 0;
      observer?.disconnect();
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
  }, [containerRef, hold, pinToLatest, readerScrolling]);

  return { catchUp, jumpToLatest, readerMoved, recheckEnd, setFollowing, settling };
}
