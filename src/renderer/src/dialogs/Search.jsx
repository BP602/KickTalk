import "@assets/styles/main.scss";
import "@assets/styles/components/CarbonChat.scss";
import "@assets/styles/dialogs/Search.scss";
import "@utils/themeUtils";

import React from "react";
import ReactDOM from "react-dom/client";
import Search from "../components/Dialogs/Search.jsx";
import SettingsProvider from "../providers/SettingsProvider.jsx";

ReactDOM.createRoot(document.getElementById("root")).render(
  <SettingsProvider>
    <Search />
  </SettingsProvider>,
);
