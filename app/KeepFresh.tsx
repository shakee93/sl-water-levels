"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";

// Keeps an open page close to live: while the tab is on screen the page's data is fetched again every 5 minutes (the gauge data
// itself changes no faster), and at once when someone comes back to a tab older than that. Hidden tabs ask for nothing.
const EVERY_MS = 5 * 60_000;
const NOT_LIVE = /^\/(?:(?:si|ta)\/)?(?:about|help|data|privacy|research|history|forecast-accuracy|flood-survey|embed|lab)(?:\/|$)/;

export function KeepFresh() {
  const router = useRouter();
  const path = usePathname();

  useEffect(() => {
    if (!path || NOT_LIVE.test(path)) return;
    let last = Date.now();
    let busy = false;

    const check = async () => {
      if (busy || document.visibilityState !== "visible" || Date.now() - last < EVERY_MS) return;
      // never under someone's fingers: a field being typed in, or an open dialog
      if (document.activeElement?.matches("input, textarea, select, [contenteditable]") || document.querySelector("dialog[open], [role=dialog]")) return;
      busy = true;
      try {
        // router.refresh() falls back to a full page load when its request fails, which on a dropped connection would replace a
        // readable page with an error. So ask for one tiny static file first.
        const ok = await fetch("/icon.svg", { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(5000) });
        if (ok.ok) {
          last = Date.now();
          router.refresh();
        }
      } catch {
        /* offline: keep the page, try again later */
      } finally {
        busy = false;
      }
    };

    const id = setInterval(check, 30_000);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pageshow", check);
    window.addEventListener("online", check);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("online", check);
    };
  }, [path, router]);

  return null;
}
