"use client";

// Every internal link uses this instead of next/link directly (owner, 7 Dec 2026: Vercel bill). next/link preloads EVERY link that
// scrolls into view, whole pages of 200-700 KB on this site; one visit to a list page asked for dozens of other pages, each of which
// could re-render and be written to the cache again. Request logs showed bursts of 50 requests in 5-90 seconds. A link is now
// preloaded only when the pointer is on it (on a touch screen the browser sends mouseenter with the tap).
import { useState, type ComponentProps } from "react";
import NextLink from "next/link";

export default function Link({ prefetch, onMouseEnter, ...props }: ComponentProps<typeof NextLink>) {
  const [near, setNear] = useState(false);
  return (
    <NextLink
      {...props}
      prefetch={prefetch ?? (near ? null : false)}
      onMouseEnter={(e) => {
        setNear(true);
        onMouseEnter?.(e);
      }}
    />
  );
}
