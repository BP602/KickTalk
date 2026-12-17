import { useKickModeration } from "../../utils/useKickModeration";
import ModActionsView from "./ModActionsView";

const ModActions = ({ chatroomName, message }) => {
  const username = message?.sender?.username;
  const { feedback, run } = useKickModeration(chatroomName, username);
  if (!chatroomName) return null;
  return <ModActionsView username={username} feedback={feedback} run={run} />;
};

export default ModActions;
