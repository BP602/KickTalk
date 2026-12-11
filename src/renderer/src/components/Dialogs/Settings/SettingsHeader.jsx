import { memo } from "react";
import { IconButton } from "@carbon/react";
import { XIcon } from "@phosphor-icons/react";

const SettingsHeader = memo(
  ({ onClose, appInfo }) => {
    return (
      <div className="settingsDialogHeader">
        <h2>
          Settings <span className="settingsDialogVersion">v {appInfo?.appVersion || "0.0.0"}</span>
        </h2>

        <IconButton kind="ghost" size="sm" label="Close" align="bottom-end" wrapperClasses="settingsDialogCloseBtn" onClick={onClose}>
          <XIcon size={16} weight="bold" aria-hidden="true" />
        </IconButton>
      </div>
    );
  },
  (prevProps, nextProps) => {
    return prevProps.appInfo?.appVersion === nextProps.appInfo?.appVersion;
  },
);

export default SettingsHeader;
