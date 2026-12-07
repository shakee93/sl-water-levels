import { BringPlacesOver } from "../BringPlacesOver";
import { getStationVerdicts, type StationVerdict } from "@/lib/stationVerdict";
import { soft } from "@/lib/soft";
import Link from "@/app/SiteLink";
import { Suspense } from "react";
import type { Metadata } from "next";
import { ogBase, ogImages } from "@/lib/seoMeta";
import { seoFor } from "@/lib/i18n/seo";
import { ArrowRight, Clock, LifeBuoy } from "lucide-react";
import { getNational, fetchStations, type NationalStation } from "@/lib/arcgis";
import { JsonLd } from "../Answer";
import { publisherLd, siteDatasetLd, webPageLd, websiteLd } from "@/lib/seo";
import { PlaceSearch } from "../PlaceSearch";
import { getSearchStations } from "../PlaceSearchData";
import { SriLankaMap } from "../SriLankaMap";
import { HmisWarnings } from "../HmisWarnings";
import { NeedsAttention } from "../NeedsAttention";
import { ReleaseLines } from "../ReleaseCard";
import { SpillWatchLine } from "../SpillWatchLine";
import { NewsCard } from "../NewsCard";
import { HowItWorks } from "../HowItWorks";
import { MyPlaces } from "../MyPlaces";
import { HomeInstallCard } from "../HomeInstallCard";
import { NearYou } from "../NearYou";
import { RiverList } from "../RiverList";
import { LegacyRedirect } from "../LegacyRedirect";
import { TimeAgo } from "../TimeAgo";
import {
  colomboTime,
  type HomeStation,
} from "../tierUi";
import { notFound } from "next/navigation";
import { isLocale, pageAlternates, type Locale } from "@/lib/i18n/config";
import { getI18n } from "@/lib/i18n/server";
import type { TFn } from "@/lib/i18n/translate";

// No cookies()/searchParams on the server, so the page is ISR-cached.
// 2 min: the fastest data the page reads (getStationVerdicts) is itself cached for 2 min and the gauges for 5, so 60 s only rewrote
// the same 700 KB page in three languages (the largest Vercel ISR write candidate, 7 Dec 2026).
export const revalidate = 120;

import { SITE } from "@/lib/seo";
import { ShareControl } from "@/app/StoryShare";
const nowMs = () => Date.now();
const STALE_MS = 3 * 3_600_000;

export async function generateMetadata({ params }: { params: Promise<{ lang: string }> }): Promise<Metadata> {
  const { lang } = await params;
  if (!isLocale(lang)) return {};
  const { t } = getI18n(lang);
  const alternates = pageAlternates(lang, "/");
  const sf = seoFor(lang);
  return {
    title: { absolute: sf("home.title") },
    description: sf("home.desc"),
    alternates: { ...alternates, types: { "application/atom+xml": `${SITE}/feed.xml` } },
    openGraph: { ...ogBase(lang), title: sf("home.title"), description: sf("home.desc"), url: `${SITE}${alternates.canonical}`, type: "website", siteName: t("site.name"), images: ogImages("home", "now", lang) },
    twitter: { card: "summary_large_image", title: sf("home.title"), description: sf("home.desc"), images: ogImages("home", "now", lang).map((i) => i.url) },
  };
}

function compact(s: NationalStation): HomeStation {
  return {
    station: s.station,
    basin: s.basin.trim(),
    latitude: s.latitude,
    longitude: s.longitude,
    href: s.href,
    tier: s.tier,
    level: s.latest?.water_level ?? null,
    unit: s.unit,
    ts: s.latest?.ts ?? null,
    rate3hM: s.rate3hM,
  };
}

export default async function Home({ params }: { params: Promise<{ lang: string }> }) {
  const { lang: raw } = await params;
  if (!isLocale(raw)) notFound();
  const lang: Locale = raw;
  const { t, p } = getI18n(lang);
  const serverNow = nowMs();
  let national: NationalStation[] | null = null;
  let stationsError: string | null = null;
  try {
    national = await getNational();
  } catch (err) {
    // Fall back to the plain station list so the page still works without levels.
    try {
      await fetchStations();
    } catch {
      stationsError = err instanceof Error ? err.message : t("err.stationsTitle");
    }
  }

  // the gauge page's own verdict (forecast lift) for the Near you card; 2.5 s cap, falls back to the raw tier
  const verdicts: Record<string, StationVerdict> = national ? await soft(getStationVerdicts().catch(() => ({})), 2500, {}) : {};
  const home = national ? national.map((s) => ({ ...compact(s), verdict: verdicts[s.station]?.v ?? s.tier })) : [];

  const hrefByStation = Object.fromEntries(home.map((s) => [s.station, s.href]));

  return (
    <main className="min-h-screen bg-gradient-to-b from-slate-50 to-white dark:from-slate-950 dark:to-slate-900 text-slate-900 dark:text-slate-100">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-10">
        <JsonLd
          graph={[
            websiteLd(lang, t("home.ldDesc")),
            publisherLd(),
            webPageLd({ lang, path: "/", name: seoFor(lang)("home.title"), description: seoFor(lang)("home.desc"), modified: national?.reduce<number | null>((m, x) => (x.latest && (m == null || x.latest.ts > m) ? x.latest.ts : m), null) }),
            siteDatasetLd(),
          ]}
        />
        <LegacyRedirect hrefByStation={hrefByStation} />

        <header className="mb-5 sm:mb-6">
          <h1 className="text-2xl sm:text-3xl md:text-4xl font-semibold tracking-tight">
            {seoFor(lang)("home.h1")}
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1.5">
            {t("home.subtitle")}
          </p>
        </header>
        <Suspense fallback={null}>
          <HmisWarnings lang={lang} />
        </Suspense>

        {stationsError ? (
          <ErrorBanner t={t} title={t("err.stationsTitle")} detail={stationsError} />
        ) : (
          <>
            <PlaceSearch variant="hero" stations={await getSearchStations()} />

            <div className="mb-5 mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
              <NationalLine t={t} snapshot={national} serverNow={serverNow} />
              <div className="flex items-center gap-3">
                <ShareControl
                  href={p("/")}
                  name={t("site.name")}
                  text={(() => {
                    const hot = (national ?? []).filter((s) => s.tier === "alert" || s.tier === "minor" || s.tier === "major").length;
                    return hot > 0 ? t("share.homeSome", { n: hot }) : t("share.homeCalm");
                  })()}
                  story={{ kind: "home", slug: "now" }}
                  iconOnlyOnMobile={false}
                />
              <Link
                href={p("/help")}
                className="inline-flex items-center gap-1 text-sm py-2.5 -my-2.5 text-slate-500 dark:text-slate-400 hover:text-sky-700 dark:hover:text-sky-300 transition"
              >
                <LifeBuoy className="size-3.5" aria-hidden />
                {t("common.floodHelpLink")}
                <ArrowRight className="size-3" aria-hidden />
              </Link>
              </div>
            </div>

            {/* the answer for the places this visitor saved comes first; nothing when none are saved */}
            <MyPlaces stations={home} />
            <HomeInstallCard />

            <BringPlacesOver />
            <NearYou stations={home} />

            <NeedsAttention lang={lang} snapshot={national} serverNow={serverNow} verdicts={verdicts} />
            <Suspense fallback={null}><ReleaseLines lang={lang} /></Suspense>
            <Suspense fallback={null}><SpillWatchLine lang={lang} /></Suspense>
            {/* latest flood-related news reports; nothing when there are none in the last day or two */}
            <Suspense fallback={null}><NewsCard lang={lang} /></Suspense>

            <HowItWorks lang={lang} className="mb-8" />

            <SriLankaMap lang={lang} stations={home} />

            <RiverList lang={lang} stations={home} />
          </>
        )}
        {stationsError && <HowItWorks lang={lang} />}
      </div>
    </main>
  );
}


function NationalLine({
  t,
  snapshot,
  serverNow,
}: {
  t: TFn;
  snapshot: NationalStation[] | null;
  serverNow: number;
}) {
  let newest: number | null = null;
  if (snapshot) {
    for (const s of snapshot) {
      const ts = s.latest?.ts;
      if (ts != null && (newest == null || ts > newest)) newest = ts;
    }
  }
  if (!snapshot || newest == null || serverNow - newest > STALE_MS) {
    return (
      <p className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
        <Clock className="size-3.5" aria-hidden />
        {newest == null ? (
          t("nat.delayedNone")
        ) : (
          <>
            {t("nat.delayedLast")}
            <TimeAgo ts={newest} serverNow={serverNow} />
          </>
        )}
      </p>
    );
  }

  let above = 0;
  for (const s of snapshot) {
    if (s.tier === "alert" || s.tier === "minor" || s.tier === "major") above++;
  }

  const bits: string[] = [];
  if (above) bits.push(t(above === 1 ? "nat.aboveOne" : "nat.aboveMany", { n: above }));
  const lead = bits.length ? bits.join(" · ") : t("nat.allBelow");

  return (
    <p className="text-xs text-slate-600 dark:text-slate-300">
      <span className="font-medium">{lead}</span>
      <span className="text-slate-500 dark:text-slate-400">
        {" "}· {t("nat.updated", { time: colomboTime(newest, t) })} (<TimeAgo ts={newest} serverNow={serverNow} />)
      </span>
    </p>
  );
}

function ErrorBanner({ t, title, detail }: { t: TFn; title: string; detail: string }) {
  return (
    <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 p-4 text-sm">
      <div className="font-semibold text-red-800 dark:text-red-300">{title}</div>
      <div className="mt-1 text-red-700 dark:text-red-400 font-mono text-xs break-all">
        {detail}
      </div>
      <p className="mt-2 text-red-700/80 dark:text-red-400/80">
        {t("err.stationsHelp")}
      </p>
    </div>
  );
}
