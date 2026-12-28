import { useSettings } from "../../providers/SettingsProvider";
import { useChatActive } from "../../utils/chatActivity";
import { useDocumentVisible, useElementVisible } from "../../utils/documentVisibility";

// Whether an emote, badge or paint may move: the user allows it, the window and the element are visible and, with "While chat
// is active" (`animateEmotes: "active"`), its chat pane is not quiet. The inputs are shared, so every occurrence in a
// pane follows the same policy. `rendered` is passed on to useElementVisible.
export const useAnimate = (elementRef, rendered = true) => {
  const { settings } = useSettings();
  const setting = settings?.general?.animateEmotes;
  const visible = useDocumentVisible();
  const onScreen = useElementVisible(elementRef, rendered);
  const active = useChatActive(setting === "active");
  return setting !== false && visible && onScreen && active;
};
