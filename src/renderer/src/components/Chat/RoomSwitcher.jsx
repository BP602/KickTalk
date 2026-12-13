import { useRef, useState } from "react";
import { Menu, MenuItem } from "@carbon/react";
import { CaretDownIcon } from "@phosphor-icons/react";
import useChatStore from "../../providers/ChatProvider";

// A split pane's title: opens a menu of the other open rooms, in tab order, to show in this pane.
// Rooms already in main or another split are marked, since picking one swaps it with this pane's room.
const RoomSwitcher = ({ chatroomId, name, onChangeRoom }) => {
  const buttonRef = useRef(null);
  const [menu, setMenu] = useState(null);

  const openMenu = () => {
    const { chatrooms, currentChatroomId, splitPaneChatrooms } = useChatStore.getState();
    const rooms = chatrooms
      .filter((room) => room.id !== chatroomId)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((room) => ({
        id: room.id,
        label: room.username,
        where: room.id === currentChatroomId ? "Main" : splitPaneChatrooms.includes(room.id) ? "Split" : undefined,
      }));
    const { left, right, top, bottom } = buttonRef.current.getBoundingClientRect();
    setMenu({ rooms, x: [left, right], y: [top, bottom] });
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="streamerNameButton"
        aria-haspopup="menu"
        aria-expanded={Boolean(menu)}
        title="Change room"
        onClick={() => (menu ? setMenu(null) : openMenu())}>
        <span className="streamerName">{name}</span>
        <CaretDownIcon size={12} weight="bold" aria-hidden="true" />
      </button>
      {menu && (
        <Menu label="Show room in this pane" size="sm" open x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
          {menu.rooms.length === 0 ? (
            <MenuItem label="No other rooms open" disabled />
          ) : (
            menu.rooms.map((room) => (
              <MenuItem key={room.id} label={room.label} shortcut={room.where} onClick={() => onChangeRoom(room.id)} />
            ))
          )}
        </Menu>
      )}
    </>
  );
};

export default RoomSwitcher;
