import "@assets/styles/components/Navbar.scss";
import clsx from "clsx";
import { Button, IconButton, TextInput } from "@carbon/react";
import { useEffect, useRef, useState } from "react";
import { XIcon } from "@phosphor-icons/react";
import useChatStore from "../providers/ChatProvider";
import useClickOutside from "../utils/useClickOutside";

// Opened from the title-bar "+" button or Ctrl/Cmd+T (or J); Escape and outside clicks close it.
const AddChatroomDialog = ({ open, onOpenChange, onChatroomAdded }) => {
  const addChatroom = useChatStore((state) => state.addChatroom);
  const [isConnecting, setIsConnecting] = useState(false);
  const [isSubmitError, setIsSubmitError] = useState(null);
  const inputRef = useRef(null);
  const dialogRef = useRef(null);

  useClickOutside(dialogRef, () => onOpenChange(false));

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === "t" || e.key.toLowerCase() === "j")) {
        e.preventDefault();
        onOpenChange(true);
      }

      if (e.key === "Escape") {
        onOpenChange(false);
      }
    };

    // Close the dialog even when an open control tooltip handles Escape.
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [onOpenChange]);

  const handleSubmit = async (e) => {
    e.preventDefault();

    const username = inputRef.current?.value.toLowerCase();
    if (!username) return;

    setIsConnecting(true);

    try {
      const newChatroom = await addChatroom(username);

      if (newChatroom?.username) {
        inputRef.current.value = "";
        onOpenChange(false);
        setTimeout(() => {
          onChatroomAdded(newChatroom.id);
        }, 0);

        return;
      }

      // Handle errors from addChatroom
      if (newChatroom?.error) {
        setIsSubmitError(newChatroom.message);
        setTimeout(() => {
          setIsSubmitError(null);
        }, 3000);
        return;
      }

      if (newChatroom?.status)
        setTimeout(() => {
          setIsSubmitError(null);
        }, 2000);
    } finally {
      setIsConnecting(false);
    }
  };

  return (
    <div className={clsx("navbarDialog", open && "open")}>
      <div className="navbarDialogBody" ref={dialogRef}>
        <div className="navbarDialogOptions">
          <div className="navbarAddChatroomDialogHeadInfo">
            <h2>Add Chatroom</h2>
            <p>Enter a channel name to add a new chatroom</p>
          </div>

          <IconButton
            className="navbarDialogClose"
            kind="ghost"
            size="sm"
            label="Close Add Chatroom"
            align="bottom-end"
            onClick={() => onOpenChange(false)}
          >
            <XIcon weight="bold" size={16} aria-hidden="true" />
          </IconButton>
        </div>

        <form onSubmit={handleSubmit} className="navbarAddForm">
          <TextInput
            id="navbar-streamer-name"
            labelText="Enter streamer name..."
            hideLabel
            size="sm"
            ref={inputRef}
            placeholder="Enter streamer name..."
            disabled={isConnecting}
          />
          {isSubmitError && (
            <div className="navbarAddError">
              {isSubmitError}
            </div>
          )}
          <Button className="navbarAddChatroomBtn navbarDialogBtn" kind="primary" size="sm" type="submit" disabled={isConnecting}>
            {isConnecting ? "Connecting..." : "Add Chatroom"}
          </Button>
        </form>
      </div>

      <div className="dialogBackgroundOverlay" />
    </div>
  );
};

export default AddChatroomDialog;
