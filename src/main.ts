import "./styles/tokens.css";
import "./styles/app.css";
import { logError, logInfo, logWarn } from "./core/logger";
import { NearWaveApp } from "./ui/app";

logInfo(
  "app",
  "NearWave initialized",
  JSON.stringify({
    build: __NW_BUILD__,
    origin: window.location.origin,
    isSecureContext: window.isSecureContext,
  }),
);

window.addEventListener("error", (ev) => {
  logError("global", ev.message || "Uncaught error", ev.error ?? ev);
});

window.addEventListener("unhandledrejection", (ev) => {
  logError("global", "Unhandled promise rejection", ev.reason);
});

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  // A cache-only SW keeps serving the previous build until the new SW takes over.
  // When a new build activates, reload immediately if no transfer is running.
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloading) return;
    const idle = Boolean(document.getElementById("start-transfer-btn"));
    if (idle) {
      reloading = true;
      logInfo("sw", "New build activated, reloading");
      window.location.reload();
    } else {
      logInfo("sw", "New build activated; will apply on next reload");
    }
  });

  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("./sw.js", { scope: "./", updateViaCache: "none" })
      .then((reg) => {
        logInfo("sw", `Service Worker registered (scope=${reg.scope})`);
        void reg.update().catch(() => undefined);
      })
      .catch((err) => {
        logWarn("sw", "Service Worker registration skipped/failed", err);
      });
  });
}

const root = document.getElementById("app");
if (root) {
  new NearWaveApp(root);
}
