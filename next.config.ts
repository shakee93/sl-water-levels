import type { NextConfig } from "next";

// The old address and the paths that keep working there after the move (see redirects below).
const SITE = "https://waterlevels.lk";
const OLD_HOST = "sl-water-levels.vercel.app";
// An app opened from the iPhone/iPad Home Screen: its user agent names the device but has no "Safari" token (Safari's does).
const IOS_HOME_SCREEN_APP = "^(?!.*Safari).*(iPhone|iPad).*$";
const OLD_KEEP = "(?!api/|api$|mcp|_next/|sw\\.js|manifest|favicon|icon|apple-icon|robots\\.txt)";

// All pages render per request (connection() in app/[lang]/layout.tsx), so the CDN caches them from headers. Vercel-CDN-Cache-Control is
// read only by Vercel's CDN (not sent to browsers) and wins over the Cache-Control that Next sets on a dynamic render. A CDN copy costs no
// ISR write. Live pages: two minutes fresh, then one more minute while a new copy renders; older than that is rendered again before
// anyone sees it, so a page never adds more than 3 minutes to the age of the data. Reference pages change daily at most.
const CDN = "public, s-maxage=120, stale-while-revalidate=60";
const SLOW_CDN = "public, s-maxage=900, stale-while-revalidate=1800";
// The embed widgets are read by many sites at once: two minutes fresh, ten minutes stale while a new copy renders.
const EMBED_CDN = "public, s-maxage=120, stale-while-revalidate=600";
const headers = [
  { key: "Vercel-CDN-Cache-Control", value: CDN },
  { key: "CDN-Cache-Control", value: CDN },
];
// /<river> and /<river>/<gauge>, minus the fixed top-level pages, the locale prefixes and the image routes.
// The fixed pages are in LIVE_PAGES or SLOW_PAGES below; rain and colombo-canals simply match the river rule.
const FIXED = "about|help|status|data|history|flood|flood-map|flood-survey|forecast-accuracy|privacy|reservoirs|research|rivers|news|embed|si|ta|en";
// (?:/|$), not just $: in the two-part rule the fixed name is followed by "/", so every /si/..., /ta/... and /history/... page
// matched as if it were /<river>/<gauge>.
const river = `:river((?!(?:${FIXED})(?:/|$))[^/]+)`;
const leaf = ":leaf((?!opengraph-image|twitter-image)[^/]+)";

const LIVE_PAGES = "rivers|flood-map|flood|reservoirs|news";
const SLOW_PAGES = "about|help|data|privacy|research|history|forecast-accuracy|flood-survey|embed";
const slowHeaders = [
  { key: "Vercel-CDN-Cache-Control", value: SLOW_CDN },
  { key: "CDN-Cache-Control", value: SLOW_CDN },
];

const STATUS_CDN = "public, s-maxage=300, stale-while-revalidate=300";
const statusHeaders = [
  { key: "Vercel-CDN-Cache-Control", value: STATUS_CDN },
  { key: "CDN-Cache-Control", value: STATUS_CDN },
];

const nextConfig: NextConfig = {
  // app/global-not-found.tsx: the body of the 404 that proxy.ts returns for addresses that do not exist (no root layout to compose it from).
  experimental: { globalNotFound: true },
  // the story images (app/api/story) read their Noto font files from disk: make sure the deployment carries them
  outputFileTracingIncludes: { "/api/story/**": ["./lib/story/fonts/**"] },
  images: {
    // Reservoir photos (app/ReservoirPhotos.tsx) are Wikimedia Commons thumbnails and nothing else.
    // News thumbnails (app/NewsThumb.tsx, owner decision 15 Nov 2026): the three outlets' own image hosts, exact; keep in step
    // with NEWS_IMAGE_HOSTS in lib/newsImage.ts (scripts/news.test.mts checks it). No CSP img-src is set, so nothing else to open.
    remotePatterns: [
      { protocol: "https", hostname: "upload.wikimedia.org", pathname: "/wikipedia/commons/**", search: "" },
      { protocol: "https", hostname: "www.newswire.lk", pathname: "/wp-content/uploads/**", search: "" },
      { protocol: "https", hostname: "bmkltsly13vb.compat.objectstorage.ap-singapore-1.oraclecloud.com", pathname: "/cdn.sg.dailymirror.lk/assets/uploads/**", search: "" },
      { protocol: "https", hostname: "media.adaderanaenglish.lk", pathname: "/articles/**", search: "" },
    ],
  },
  async redirects() {
    return [
      // /rain-map was shared as the rain map's address before the page settled on /rain.
      { source: "/rain-map", destination: "/rain", permanent: true },
      { source: "/:lang(si|ta)/rain-map", destination: "/:lang/rain", permanent: true },
      // www.waterlevels.lk -> waterlevels.lk: one address for search engines and sharing
      { source: "/:path*", has: [{ type: "host", value: "www.waterlevels.lk" }], destination: "https://waterlevels.lk/:path*", permanent: true },
      // The move to waterlevels.lk (MIGRATION.md): every page on the old address goes to the same page there, permanently,
      // so search engines carry each page's ranking across. Left working on the old address: /api (apps, scripts, POSTs from
      // pages already open), /mcp, Next's own files, the service worker and the manifest (installed apps and push alerts),
      // and /api/move. Visitors whose phone keeps saved places (cookie sl_has_data, app/SavedDataMarker.tsx) are rewritten to
      // /api/move instead (below), which carries their data across first.
      {
        source: `/:path(${OLD_KEEP}.*)`,
        has: [{ type: "host", value: OLD_HOST }],
        missing: [{ type: "cookie", key: "sl_has_data" }, { type: "header", key: "user-agent", value: IOS_HOME_SCREEN_APP }],
        destination: `${SITE}/:path`,
        permanent: true,
      },
    ];
  },
  async rewrites() {
    return {
      beforeFiles: [
        // the widgets without a chart are plain HTML with a 1 KB script (pages/api/embed-static/[widget].ts), not React pages
        { source: "/embed/:widget(now|reservoirs|ticker)", destination: "/api/embed-static/:widget" },
        { source: "/embed/:widget(river|town)/:slug", destination: "/api/embed-static/:widget?slug=:slug" },
        { source: `/:path(${OLD_KEEP}.*)`, has: [{ type: "host", value: OLD_HOST }, { type: "cookie", key: "sl_has_data" }], destination: "/api/move?to=/:path" },
        // the app installed on an iPhone/iPad Home Screen keeps its own storage, and may never have got the cookie: always hand over
        { source: `/:path(${OLD_KEEP}.*)`, has: [{ type: "host", value: OLD_HOST }, { type: "header", key: "user-agent", value: IOS_HOME_SCREEN_APP }], destination: "/api/move?to=/:path" },
      ],
    };
  },
  async headers() {
    const lang = ["", "/:lang(si|ta)"];
    // The embeddable widgets (/embed/<widget>): the only pages any site may frame, never indexed, cached like the other live pages.
    // (The /embed guide page and every other page keep the default framing policy.)
    const WIDGET = "/embed/:widget(card|river|gauge|forecast|town|now|reservoirs|ticker)";
    const embedHeaders = [
      { key: "Vercel-CDN-Cache-Control", value: EMBED_CDN },
      { key: "CDN-Cache-Control", value: EMBED_CDN },
      { key: "Content-Security-Policy", value: "frame-ancestors *" },
      { key: "X-Robots-Tag", value: "noindex, nofollow" },
    ];
    const embeds = [{ source: WIDGET, headers: embedHeaders }, { source: `${WIDGET}/:slug*`, headers: embedHeaders }];
    return embeds.concat(lang.flatMap((l) => [
      { source: `${l}/${river}`, headers },
      { source: `${l}/${river}/${leaf}`, headers },
      { source: `${l}/flood/:town`, headers },
      { source: `${l}/reservoirs/:slug`, headers },
      { source: l || "/", headers },
      { source: `${l}/:page(${LIVE_PAGES})`, headers },
      // the status page runs every data-source check, so a longer window
      { source: `${l}/status`, headers: statusHeaders },
      { source: `${l}/:page(${SLOW_PAGES})`, headers: slowHeaders },
      { source: `${l}/:page(history|research)/:rest+`, headers: slowHeaders },
    ])).concat([
      // /api/embed would otherwise match the /<river>/<gauge> rule above (60 s): the widgets' data gets the longer embed window
      { source: "/api/embed", headers: [{ key: "Vercel-CDN-Cache-Control", value: EMBED_CDN }, { key: "CDN-Cache-Control", value: EMBED_CDN }] },
      // the share images: five minutes fresh, ten stale (also set by the route itself)
      { source: "/api/story/:kind/:slug", headers: [{ key: "Vercel-CDN-Cache-Control", value: "public, s-maxage=300, stale-while-revalidate=600" }, { key: "CDN-Cache-Control", value: "public, s-maxage=300, stale-while-revalidate=600" }] },
      // sitemap renders on request (app/sitemap.ts): one copy an hour from the CDN
      { source: "/sitemap.xml", headers: [{ key: "Vercel-CDN-Cache-Control", value: "public, s-maxage=3600, stale-while-revalidate=86400" }, { key: "CDN-Cache-Control", value: "public, s-maxage=3600, stale-while-revalidate=86400" }] },
    ]);
  },
};

export default nextConfig;
