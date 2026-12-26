import { useState, useEffect } from "react";
import { Dropdown, IconButton } from "@carbon/react";
import { PlayIcon } from "@phosphor-icons/react";

const optionToString = (item) => item?.name ?? "";

const getSelectedName = (notifications) => {
  if (notifications?.soundFileName) return notifications.soundFileName;
  if (notifications?.soundFile) {
    const filename = notifications.soundFile.split(/[/\\]/).pop();
    return filename.split(".")[0].replace(/_/g, " ");
  }
  return "default";
};

const NotificationFilePicker = ({ getOptions, onChange, settingsData, disabled }) => {
  const [options, setOptions] = useState([]);
  const name = getSelectedName(settingsData?.notifications);
  // Match playback's fallback when an upgrade removes a bundled sound.
  const selectedItem = options.find((opt) => opt.name === name) ?? options.find((opt) => opt.name === "default");

  useEffect(() => {
    const fetchOptions = async () => {
      const initialOptions = await getOptions();
      setOptions(initialOptions);
    };
    fetchOptions();
  }, [getOptions]);

  const handleChange = (opt) => {
    onChange("notifications", {
      ...settingsData?.notifications,
      soundFile: opt.value,
      soundFileName: opt.name,
    });
  };

  // Carbon's Dropdown has no open callback; focus always precedes opening (keyboard or pointer).
  const refreshOptions = async () => {
    setOptions(await getOptions());
  };

  return (
    <div className="notificationFilePickerContainer">
      <IconButton
        kind="ghost"
        size="sm"
        label="Play sound"
        onClick={() => {
          window.app.notificationSounds
            .getSoundUrl(settingsData?.notifications?.soundFile)
            .then((soundUrl) => {
              const audio = new Audio(soundUrl);
              audio.volume = settingsData?.notifications?.volume || 0.1;
              audio.play().catch((error) => {
                console.error("Error playing sound:", error);
              });
            })
            .catch((error) => {
              console.error("Error loading sound file:", error);
            });
        }}>
        <PlayIcon size={14} weight="fill" aria-hidden="true" />
      </IconButton>
      <div className="notificationFilePickerDropdown" onFocusCapture={refreshOptions}>
        <Dropdown
          id="settings-notification-sound-file"
          titleText="Sound File"
          label="Sound File"
          className="settingsCarbonControl settingsCarbonDropdown"
          size="sm"
          hideLabel
          autoAlign
          disabled={disabled}
          items={options}
          itemToString={optionToString}
          selectedItem={selectedItem}
          onChange={({ selectedItem: opt }) => opt && handleChange(opt)}
        />
      </div>
    </div>
  );
};

export default NotificationFilePicker;
