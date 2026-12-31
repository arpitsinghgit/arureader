/* Desktop auto-update (Tauri updater plugin). No-ops on the web build:
   the check only runs inside the Tauri shell, where it asks GitHub for the
   latest published release's signed update manifest. */
import { isTauri } from "@tauri-apps/api/core";

export interface AvailableUpdate {
  version: string;
  body: string;
}

type PendingUpdate = {
  downloadAndInstall: (
    cb?: (e: { event: string; data?: { contentLength?: number; chunkLength?: number } }) => void,
  ) => Promise<void>;
};

let pending: PendingUpdate | null = null;

export async function checkForUpdate(): Promise<AvailableUpdate | null> {
  if (!isTauri()) return null;
  try {
    const { check } = await import("@tauri-apps/plugin-updater");
    const update = await check();
    if (!update) return null;
    pending = update as unknown as PendingUpdate;
    return { version: update.version, body: update.body ?? "" };
  } catch {
    return null;
  }
}

export async function installPendingUpdate(onProgress: (pct: number | null) => void): Promise<void> {
  if (!pending) return;
  let total = 0;
  let downloaded = 0;
  await pending.downloadAndInstall((e) => {
    if (e.event === "Started") {
      total = e.data?.contentLength ?? 0;
      onProgress(total > 0 ? 0 : null);
    } else if (e.event === "Progress") {
      downloaded += e.data?.chunkLength ?? 0;
      onProgress(total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null);
    } else if (e.event === "Finished") {
      onProgress(100);
    }
  });
  const { relaunch } = await import("@tauri-apps/plugin-process");
  await relaunch();
}
