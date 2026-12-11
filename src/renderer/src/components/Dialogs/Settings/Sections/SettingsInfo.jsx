import { Toggletip, ToggletipButton, ToggletipContent } from "@carbon/react";
import { InfoIcon } from "@phosphor-icons/react";

// Info button beside a setting's title. Opens a Carbon toggletip with the help text; `label` names the setting.
const SettingsInfo = ({ label, children }) => (
  <Toggletip align="bottom-start" autoAlign className="settingsInfoToggletip">
    <ToggletipButton label={`About ${label}`}>
      <InfoIcon size={14} weight="fill" aria-hidden="true" />
    </ToggletipButton>
    <ToggletipContent>{children}</ToggletipContent>
  </Toggletip>
);

export default SettingsInfo;
