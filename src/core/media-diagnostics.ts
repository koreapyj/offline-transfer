import { logInfo } from "./logger";

export type MediaKind = "camera" | "microphone";

const IN_APP_BROWSER_RE =
  /KAKAOTALK|NAVER\(inapp|Instagram|FBAN|FBAV|FB_IAB|Line\/|DaumApps|everytimeApp|SamsungBrowser\/[\d.]+ .*wv|; wv\)/i;

export function detectInAppBrowser(): boolean {
  return (
    typeof navigator !== "undefined" &&
    IN_APP_BROWSER_RE.test(navigator.userAgent || "")
  );
}

async function queryPermission(
  kind: MediaKind,
): Promise<PermissionState | "unsupported"> {
  try {
    if (!navigator.permissions?.query) return "unsupported";
    const res = await navigator.permissions.query({
      name: kind as PermissionName,
    });
    return res.state;
  } catch {
    return "unsupported";
  }
}

/**
 * Produce an actionable hint for a NotAllowedError / SecurityError from getUserMedia.
 * elapsedMs = time between calling getUserMedia and the rejection; a near-instant
 * rejection while permission state is "prompt" means no prompt was ever shown.
 */
export async function explainMediaDenial(
  err: unknown,
  kinds: MediaKind[],
  elapsedMs: number,
): Promise<string> {
  const name = err instanceof Error ? err.name : "";
  const states: Record<string, string> = {};
  for (const k of kinds) states[k] = await queryPermission(k);
  const inApp = detectInAppBrowser();
  const standalone =
    typeof window !== "undefined" &&
    (window.matchMedia?.("(display-mode: standalone)").matches ||
      (navigator as unknown as { standalone?: boolean }).standalone === true);

  logInfo(
    "permissions",
    "Denial diagnostics",
    JSON.stringify({
      errorName: name,
      elapsedMs: Math.round(elapsedMs),
      states,
      inAppBrowser: inApp,
      standalone,
      userActivation: (
        navigator as unknown as { userActivation?: { isActive: boolean } }
      ).userActivation?.isActive,
      ua: navigator.userAgent,
    }),
  );

  const label = kinds.join(" and ");
  if (name === "NotReadableError" || name === "AbortError") {
    return `The ${label} is in use by another app or failed to start. Close other apps using it and retry.`;
  }
  if (name !== "NotAllowedError" && name !== "SecurityError") return "";

  if (inApp) {
    return `This in-app browser blocks ${label} access. Open the page in Chrome or Safari.`;
  }
  const blocked = kinds.filter((k) => states[k] === "denied");
  if (blocked.length > 0) {
    return `${blocked.join(" and ")} access is blocked for this site. Tap the icon left of the address bar → Permissions → allow ${blocked.join(" and ")}, then reload.`;
  }
  if (elapsedMs < 250) {
    return `The browser rejected the request without showing a prompt. Check that your browser app itself is allowed to use the ${label} in system settings (Android: Settings → Apps → browser → Permissions; iOS: Settings → browser → Camera/Microphone).`;
  }
  return `The permission prompt was dismissed or denied. Retry and choose "Allow".`;
}
