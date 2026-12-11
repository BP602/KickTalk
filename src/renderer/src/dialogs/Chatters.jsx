import "@assets/styles/main.scss";
import "@assets/styles/components/CarbonChat.scss";
import "@assets/styles/dialogs/Chatters.scss";
import "@utils/themeUtils";

import React from "react";
import ReactDOM from "react-dom/client";
import Chatters from "../components/Dialogs/Chatters";
import SettingsProvider from "../providers/SettingsProvider.jsx";

ReactDOM.createRoot(document.getElementById("root")).render(
  <SettingsProvider>
    <Chatters />
  </SettingsProvider>,
);
