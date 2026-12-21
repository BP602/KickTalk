import "@assets/styles/main.scss";
import "@assets/styles/components/CarbonChat.scss";
import SettingsProvider from "../providers/SettingsProvider";

import React from "react";
import ReactDOM from "react-dom/client";
import Auth from "../components/Dialogs/Auth";

ReactDOM.createRoot(document.getElementById("root")).render(
  <SettingsProvider>
    <Auth />
  </SettingsProvider>,
);
