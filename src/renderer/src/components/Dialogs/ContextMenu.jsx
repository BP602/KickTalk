import { useEffect, useState } from "react";
import { Button } from "@carbon/react";
import { ArrowUpRightIcon } from "@phosphor-icons/react";

const ContextMenu = (data) => {
  const [dialogData, setDialogData] = useState(null);

  useEffect(() => {
    const handleContextMenuData = (data) => {
      setDialogData(data);
    };

    const contextMenuDataCleanup = window.app.contextMenu.onData(handleContextMenuData);
    return () => contextMenuDataCleanup();
  }, []);

  return (
    <>
      {dialogData?.type === "message" && (
        <div className="contextMenuWrapper">
          <div className="contextMenuItem">
            <p>asdasd</p>
          </div>
        </div>
      )}

      {dialogData?.type === "streamer" && (
        <div className="contextMenuWrapper">
          <Button
            kind="ghost"
            size="sm"
            renderIcon={ArrowUpRightIcon}
            onClick={() => window.app.utils.openExternal(dialogData?.data?.url)}>
            Open Stream in Browser
          </Button>
        </div>
      )}
    </>
  );
};

export default ContextMenu;
