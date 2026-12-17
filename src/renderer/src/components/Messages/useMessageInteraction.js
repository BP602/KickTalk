import { useCallback, useEffect, useRef, useState } from "react";

function isMessageTarget(container, target) {
  const row = target?.closest?.("[data-message-id]");
  return row != null && container.contains(row);
}

export default function useMessageInteraction(containerRef) {
  const [interacting, setInteracting] = useState(false);
  const hovered = useRef(false);
  const pressed = useRef(null);

  const sync = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const selection = container.ownerDocument.getSelection();
    const selecting = selection && !selection.isCollapsed && container.contains(selection.anchorNode);
    setInteracting(Boolean(hovered.current || pressed.current !== null || selecting));
  }, [containerRef]);

  useEffect(() => {
    const document = containerRef.current.ownerDocument;
    const window = document.defaultView;
    const release = (event) => {
      if (event.pointerId !== pressed.current) return;
      pressed.current = null;
      sync();
    };
    const blur = () => {
      hovered.current = false;
      pressed.current = null;
      sync();
    };
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("blur", blur);
    document.addEventListener("selectionchange", sync);
    return () => {
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("blur", blur);
      document.removeEventListener("selectionchange", sync);
    };
  }, [containerRef, sync]);

  const hover = (event, target) => {
    if (event.pointerType === "touch") return;
    const next = isMessageTarget(event.currentTarget, target);
    if (hovered.current === next) return;
    hovered.current = next;
    sync();
  };

  return {
    interacting,
    onPointerOver: (event) => hover(event, event.target),
    onPointerOut: (event) => hover(event, event.relatedTarget),
    onPointerDownCapture: (event) => {
      if (!event.isPrimary || event.button !== 0 || !isMessageTarget(event.currentTarget, event.target)) return;
      pressed.current = event.pointerId;
      sync();
    },
  };
}
