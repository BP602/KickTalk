import "@assets/styles/main.scss";
import "@utils/themeUtils";

import React from "react";
import ReactDOM from "react-dom/client";
import User from "../components/Dialogs/User";
import SettingsProvider from "../providers/SettingsProvider.jsx";

ReactDOM.createRoot(document.getElementById("root")).render(
  <SettingsProvider>
    <User />
  </SettingsProvider>,
);
