// Dedicated entry for the Settings webview — never mounts the popover/load/tick loop.
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-sans/700.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "@fontsource/ibm-plex-mono/600.css";
import { mountSettingsWindow } from "./settings-window";
import { t } from "./i18n";
import { initTheme } from "./theme";
import { getCurrentWindow } from "@tauri-apps/api/window";

declare global {
  interface Window {
    __BIRDNION_MODE__?: string;
    __BIRDNION_WINDOWS_TITLEBAR__?: boolean;
  }
}

window.__BIRDNION_MODE__ = "settings";

window.addEventListener("DOMContentLoaded", () => {
  if (window.__BIRDNION_WINDOWS_TITLEBAR__) {
    const native = getCurrentWindow();
    const titlebar = document.createElement("header");
    titlebar.className = "settings-titlebar";
    const label = document.createElement("div");
    label.className = "settings-titlebar-label";
    label.textContent = "BirdNion · Settings";
    label.addEventListener("mousedown", (event) => {
      if (event.button !== 0) return;
      if (event.detail === 2) void native.toggleMaximize();
      else void native.startDragging();
    });
    titlebar.append(label);
    for (const [text, accessible, action] of [
      ["−", "Minimize", () => native.minimize()],
      ["□", "Maximize or restore", () => native.toggleMaximize()],
      ["×", "Close Settings", () => native.close()],
    ] as const) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = text;
      button.setAttribute("aria-label", accessible);
      button.addEventListener("click", () => { void action(); });
      titlebar.append(button);
    }
    document.body.classList.add("settings-custom-titlebar");
    document.body.prepend(titlebar);
  }
  initTheme();
  void mountSettingsWindow()
    .catch((err) => {
      const app = document.querySelector("#app");
      if (app) app.textContent = `${t("loadError")}: ${err}`;
      console.error("settings mount failed", err);
    });
});
