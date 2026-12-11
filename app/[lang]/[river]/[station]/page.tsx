import { SpillWarningNote } from "@/app/SpillWarningNote";
import { stationDisplayName } from "@/lib/displayName";
import { isLocale, pageAlternates, type Locale } from "@/lib/i18n/config";
import { getI18n } from "@/lib/i18n/server";
import { riverName } from "@/lib/i18n/format";
import { gaugeMeta, ogBase, ogImages } from "@/lib/seoMeta";
import type { TFn } from "@/lib/i18n/translate";
import { Suspense } from "react";
import { connection } from "next/server";
import Link from "@/app/SiteLink";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { AnswerLine, JsonLd } from "@/app/Answer";
import { NextHourFaq, StationNextHourLine } from "@/app/NextHour";
import { stationAnswer, stationFaq } from "@/lib/answers";
import { breadcrumbLd, placeLd, publisherLd, webPageLd, DATA_BRANCH } from "@/lib/seo";
import {
  fetchStations,
  getNational,
  type Station,
  type NationalStation,
} from "@/lib/arcgis";
import { basinPath, resolveStation, stationPath, stationSlug } from "@/lib/slug";
import { formatLevel, readingLooksUnreliable } from "@/lib/units";
import { EmbedLink } from "@/app/EmbedLink";
import { StationPicker } from "@/app/StationPicker";
import { StationFinder } from "@/app/StationFinder";
import { StationCard } from "@/app/StationCard";
import { StationCardSkeleton, VerdictSkeleton } from "@/app/StationCardSkeleton";
import { StationHelpCard } from "@/app/StationHelpCard";
import { BasinFlow } from "@/app/BasinFlow";
import { BasinDams } from "@/app/BasinDams";
import { InTheNews } from "@/app/InTheNews";
import { Forecast } from "@/app/Forecast";
import { FloodHistoryCard } from "@/app/history/FloodHistoryCard";
import { Anomaly } from "@/app/Anomaly";
import { TideLineClient } from "@/app/colombo/TideLineClient";
import { BetweenReadings } from "@/app/colombo/BetweenReadings";
import { AccuracyFeedback } from "@/app/feedback/AccuracyFeedback";
import { SpotNudge } from "@/app/feedback/SpotNudge";
import { fbFor } from "@/lib/i18n/feedback";
import { d1Configured } from "@/lib/d1";
import { ReleaseCard } from "@/app/ReleaseCard";
import { RiverReservoirs } from "@/app/reservoirs/RiverReservoirs";
import { RiverMap } from "@/app/RiverMap";
import { StationNearby } from "@/app/StationNearby";
import { StickyContext } from "@/app/StickyContext";
import { colomboTime, tierLabel } from "@/app/tierUi";
import { HmisGaugeNote } from "@/app/HmisGaugeNote";
import { GaugeOutageNote } from "@/app/GaugeOutageNote";
import { HmisWarnings } from "@/app/HmisWarnings";
import { GroundRainLine } from "@/app/GroundRainLine";
import { StreetNotes } from "@/app/colombo/StreetNotes";
import { FasterReading } from "@/app/FasterReading";
import { TownsOnGauge } from "@/app/flood/TownsOnGauge";

import { SITE } from "@/lib/seo";

// Rendered per request (see `await connection()` in the page) and cached by the CDN for 60 s with a
// 5 min stale window (proxy.ts sets the header), not prerendered and not ISR: an ISR render waits for
// every Suspense boundary before sending a byte (9-12 s on a cache miss, measured 24 Oct), while a
// dynamic render sends the heading, the answer sentence and the shell as soon as the station list and
// gauge snapshot are in and streams the slow parts. Nothing is prerendered at build either, so a
// deploy never depends on ArcGIS, Google Sheets or the Mahaweli/DMC servers.

/** "Hanwella Kelani Ganga water level": the river is in the heading because people search town + river. */
function heading(t: TFn, station: string, basin: string | null | undefined, lang: Locale): string {
  const name = stationDisplayName(station);
  const rv = (basin ?? "").trim();
  return rv ? t("station.heading", { name, river: riverName(rv, lang) }) : t("station.headingNoRiver", { name });
}

// the flood map (and its report route) covers only the Kelani corridor: gauges outside it get no "mark your spot" step
const hasPoint = (lat: number, lon: number) => Number.isFinite(lat) && Number.isFinite(lon);

export async function generateMetadata({
  params,
}: {
  params: Promise<{ lang: string; river: string; station: string }>;
}): Promise<Metadata> {
  const { lang, river, station: stationParam } = await params;
  if (!isLocale(lang)) return {};
  const { t } = getI18n(lang);

  let stations: Station[] = [];
  try {
    stations = await fetchStations();
  } catch {
    return {};
  }

  const resolved = resolveStation(stations, river, stationParam);
  if (!resolved) return {};

  const alternates = pageAlternates(lang, `/${river}/${stationParam}`);
  const canonical = alternates.canonical;

  try {
    // The same cached national snapshot the page body and its answer line read (getNational), not a second fetch of this
    // gauge: two caches gave 10.2 ft in the snippet against 9.9 ft on the page (audit, 4 Nov 2026).
    const nat = (await getNational()).find((x) => x.station === resolved.station) ?? null;
    if (!nat) throw new Error("gauge not in the national snapshot");
    const level = nat.tier !== "stale" ? nat.latest?.water_level : null;
    const unit = nat.unit;
    // a negative level, a stuck zero or a datum-fault gauge: no number in the snippet, no forecast promised (words only, the step is unchanged)
    const unreliable = readingLooksUnreliable(resolved.station, level, unit);
    // Marks come straight from the gauge's own thresholds; a mark that does not exist is left out, never invented.
    const markText = (v: number | null) => (v == null ? "—" : formatLevel(v, unit, 1));
    // official steps only: near alert is Normal
    const tier = nat.tier === "watch" ? "normal" : nat.tier;

    const name = stationDisplayName(resolved.station);
    // No live number in the title: it goes stale in search snippets.
    const oneGauge = stations.filter((x) => x.basin.trim() === (nat.basin || resolved.basin).trim()).length === 1;
    const gm = gaugeMeta(lang, {
      gauge: name,
      basin: nat.basin || resolved.basin || "Sri Lanka",
      oneGauge,
      unreliable,
      ...(level != null && !unreliable
        ? {
            // Feet like the page itself (metre gauges converted); a gauge of unknown unit stays unitless.
            level: formatLevel(level, unit, 1),
            status: tier === "none" ? "" : t(`tier.${tier}` as "tier.alert"),
            alert: markText(nat.thresholds.alert),
            minor: markText(nat.thresholds.minor),
            major: markText(nat.thresholds.major),
          }
        : {}),
    });
    const titleBits = gm.title;
    const descBits = gm.description;

    return {
      title: { absolute: titleBits },
      description: descBits,
      alternates,
      openGraph: { ...ogBase(lang),
        title: titleBits,
        description: descBits,
        url: `${SITE}${canonical}`,
        type: "website",
        images: ogImages("gauge", stationSlug(resolved.station), lang),
      },
      twitter: {
        card: "summary_large_image",
        title: titleBits,
        description: descBits,
        images: ogImages("gauge", stationSlug(resolved.station), lang).map((i) => i.url),
      },
    };
  } catch {
    return {
      title: { absolute: gaugeMeta(lang, { gauge: stationDisplayName(resolved.station), basin: resolved.basin, oneGauge: false }).title },
      alternates,
    };
  }
}

// No searchParams / cookies here: that would make the page dynamic (no-store). The chart range
// (?days) is read on the client, so this route stays ISR-cached (revalidate = 60).
export default async function StationPage({
  params,
}: {
  params: Promise<{ lang: string; river: string; station: string }>;
}) {
  await connection();
  const { lang: rawLang, river, station: stationParam } = await params;
  if (!isLocale(rawLang)) notFound();
  const lang: Locale = rawLang;
  const { t, p } = getI18n(lang);

  // Start the gauge snapshot together with the station list (they used to run one after the other).
  const nationalP = getNational().catch(() => [] as NationalStation[]);
  let stations: Station[] = [];
  let stationsError: string | null = null;
  try {
    stations = await fetchStations();
  } catch (err) {
    stationsError = err instanceof Error ? err.message : t("err.stationsTitle");
  }

  const resolved = stationsError
    ? null
    : resolveStation(stations, river, stationParam);
  if (!stationsError && !resolved) notFound();

  const station = resolved?.station ?? "";
  const basin = resolved?.basin ?? "";

  const canonical = p(`/${river}/${stationParam}`);

  // The one-sentence answer and FAQ come from the same snapshot the chart and verdict use.
  const nationalAll = await nationalP;
  const nat = resolved ? (nationalAll.find((x) => x.station === resolved.station) ?? null) : null;
  const answer = nat ? stationAnswer(lang, t, nat) : null;
  const mt = lang !== "en" ? t("common.machineTranslated") : undefined;
  const gmeta = resolved
    ? gaugeMeta(lang, { gauge: stationDisplayName(station), basin, oneGauge: stations.filter((x) => x.basin === basin).length === 1 })
    : null;

  return (
    <main className="min-h-screen bg-gradient-to-b from-slate-50 to-white dark:from-slate-950 dark:to-slate-900 text-slate-900 dark:text-slate-100">
      <div className="max-w-4xl mx-auto px-4 sm:px-6 py-6 sm:py-10">
        {resolved && (
          <JsonLd
            graph={[
              webPageLd({
                lang,
                path: `/${river}/${stationParam}`,
                name: gmeta?.title ?? heading(t, station, basin, lang),
                description: answer ?? heading(t, station, basin, lang),
                modified: nat?.latest?.ts,
                speakable: [".answer-line"],
              }),
              breadcrumbLd(
                [
                  { name: t("crumb.allBasins"), path: "/rivers" },
                  { name: riverName(basin, lang), path: basinPath(basin) },
                  { name: stationDisplayName(station), path: `/${river}/${stationParam}` },
                ],
                lang,
              ),
              ...(nat && Number.isFinite(nat.latitude) && Number.isFinite(nat.longitude)
                ? [
                    {
                      ...placeLd({
                        name: `${stationDisplayName(station)} river gauge, ${riverName(basin, lang)}`,
                        lat: nat.latitude,
                        lon: nat.longitude,
                        url: `${SITE}${canonical}`,
                        containedIn: `${riverName(basin, lang)}, Sri Lanka`,
                      }),
                      "@id": `${SITE}${canonical}#gauge`,
                    },
                  ]
                : []),
            ]}
          />
        )}

        {resolved && (
          <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{
              __html: JSON.stringify(datasetLd(resolved.station, basin, stations, canonical, lang, nat?.latest?.ts, nat?.source)),
            }}
          />
        )}

        {resolved && nat && (
          <StickyContext
            label={t("sticky.label")}
            backLabel={t("sticky.back")}
            crumbs={[{ label: riverName(basin, lang), href: p(basinPath(basin)) }, { label: stationDisplayName(station) }]}
            // official steps only: near alert is Normal, and the forecast lift is not an official step
            pill={{ label: tierLabel(t, nat.tier === "watch" ? "normal" : nat.tier), tier: nat.tier === "watch" ? "normal" : nat.tier }}
            bits={nat.latest ? [...(readingLooksUnreliable(nat.station, nat.latest.water_level, nat.unit) ? [] : [formatLevel(nat.latest.water_level, nat.unit)]), colomboTime(nat.latest.ts, t)] : []}
          />
        )}

        {resolved && (
          <nav className="text-xs text-slate-500 dark:text-slate-400 mb-3">
            <Link href={p("/rivers")} className="hover:underline inline-block py-3 -my-3">
              {t("crumb.allBasins")}
            </Link>{" "}
            <span aria-hidden>›</span>{" "}
            <Link href={p(basinPath(basin))} className="hover:underline inline-block py-3 -my-3">
              {riverName(basin, lang)}
            </Link>{" "}
            <span aria-hidden>›</span>{" "}
            <span className="text-slate-700 dark:text-slate-300">{station ? stationDisplayName(station) : ""}</span>
          </nav>
        )}

        <header className="mb-4 sm:mb-5">
          <h1 className="text-xl sm:text-2xl md:text-3xl font-semibold tracking-tight">
            {gmeta ? gmeta.h1 : t("station.fallbackHeading")}
          </h1>
          {(gmeta?.sub || gmeta?.alias) && (
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
              {gmeta.riverLink && gmeta.sub && (
                <>
                  <Link href={p(basinPath(basin))} className="underline underline-offset-2 hover:text-sky-700 dark:hover:text-sky-300">{gmeta.riverLink}</Link>
                  {" · "}
                </>
              )}
              {gmeta.sub}
              {gmeta.alias && ` · ${gmeta.alias}`}
            </p>
          )}
          {answer && <AnswerLine text={answer} note={mt} />}
          {nat && nat.tier !== "stale" && (
            <Suspense key={`nh-${station}`} fallback={null}>
              <StationNextHourLine lang={lang} basin={basin} station={station} />
            </Suspense>
          )}
          {resolved && <HmisGaugeNote lang={lang} station={station} nat={nat} all={nationalAll} />}
          {resolved && <GaugeOutageNote lang={lang} station={station} />}
          {nat && (
            <Suspense key={`ground-${station}`} fallback={null}>
              <GroundRainLine lang={lang} lat={nat.latitude} lon={nat.longitude} className="mt-2" />
            </Suspense>
          )}
          <Suspense key={`fast-${station}`} fallback={null}>
            <FasterReading lang={lang} station={station} />
          </Suspense>
          {d1Configured() && nat && hasPoint(nat.latitude, nat.longitude) && <SpotNudge label={fbFor(lang)("fb.spotNudge")} />}
        </header>

        {stationsError ? (
          <ErrorBanner t={t} title={t("err.stationsTitle")} detail={stationsError} />
        ) : (
          <>
            <Suspense key={`hmiswarn-${station}`} fallback={null}><HmisWarnings lang={lang} /></Suspense>
            <Suspense key={`release-${station}`} fallback={null}><ReleaseCard lang={lang} station={station} basin={basin} /></Suspense>
            <Suspense key={`spillwarn-${station}`} fallback={null}><SpillWarningNote lang={lang} station={station} basin={basin} /></Suspense>

            <Suspense key={`forecast-${station}`} fallback={<VerdictSkeleton />}>
              <Forecast lang={lang} basin={basin} selectedStation={station} />
            </Suspense>

            {station === "Nagalagam Street" && nat && hasPoint(nat.latitude, nat.longitude) && (
              <Suspense key={`street-notes-${station}`} fallback={null}>
                <StreetNotes lang={lang} tone={nat.tier} lat={nat.latitude} lon={nat.longitude} station={station} />
              </Suspense>
            )}
            {station === "Nagalagam Street" && <BetweenReadings />}
            {station === "Nagalagam Street" && <TideLineClient />}

            {d1Configured() && nat && <AccuracyFeedback page="station" station={station} name={stationDisplayName(station)} tone={nat.tier} spot={hasPoint(nat.latitude, nat.longitude) ? { lat: nat.latitude, lon: nat.longitude } : undefined} />}

            <StationNearby
              current={station}
              gauges={stations.map((s) => ({
                station: s.station,
                basin: s.basin.trim(),
                latitude: s.latitude,
                longitude: s.longitude,
                href: stationPath(s.basin, s.station),
              }))}
            />

            <Suspense key={`anomaly-${station}`} fallback={null}>
              <Anomaly lang={lang} basin={basin} selectedStation={station} />
            </Suspense>

            <Suspense key={`chart-${station}`} fallback={<StationCardSkeleton />}>
              <StationCard lang={lang} stationName={station} basin={basin} />
            </Suspense>

            {/* A river with one gauge has no river page to hold its map: it lives here, under the water-level chart. */}
            {stations.filter((s) => s.basin === basin).length === 1 && (
              <Suspense key={`map-${station}`} fallback={null}><RiverMap lang={lang} basin={basin} focusStation={station} /></Suspense>
            )}

            <Suspense key={`history-${station}`} fallback={null}>
              <FloodHistoryCard lang={lang} basin={basin} station={station} />
            </Suspense>

            <section className="mt-6">
              <label htmlFor="station-picker" className="block text-sm text-slate-600 dark:text-slate-400 mb-1.5 font-medium">
                {t("station.other")}
              </label>
              <StationPicker stations={stations} current={station} id="station-picker" />
              <div className="mt-3">
                <StationFinder stations={stations} />
              </div>
            </section>

            <Suspense key={`flow-${station}`} fallback={null}>
              <BasinFlow lang={lang} basin={basin} selectedStation={station} />
            </Suspense>

            <Suspense key={`reservoirs-${station}`} fallback={null}><RiverReservoirs lang={lang} basin={basin} station={station} /></Suspense>

            <Suspense key={`dams-${station}`} fallback={null}>
              <BasinDams basin={basin} lang={lang} />
            </Suspense>

            <Suspense key={`news-${station}`} fallback={null}><InTheNews lang={lang} basin={basin} /></Suspense>

            <TownsOnGauge lang={lang} station={station} />

            <EmbedLink lang={lang} widget="card" id={stationParam} />
            <EmbedLink lang={lang} widget="forecast" id={stationParam} />

            <Suspense key={`helplink-${station}`} fallback={null}>
              <StationHelpCard lang={lang} basin={basin} station={station} variant="link" />
            </Suspense>

            {nat && answer && (
              <Suspense key={`faq-${station}`} fallback={null}>
                <NextHourFaq lang={lang} basin={basin} build={(m) => stationFaq(lang, nat, answer, m?.[station] ?? null)} note={mt} />
              </Suspense>
            )}
          </>
        )}
      </div>
    </main>
  );
}

const ARCGIS_GAUGES =
  "https://services3.arcgis.com/J7ZFXmR8rSmQ3FGf/arcgis/rest/services/gauges_2_view/FeatureServer/0/query";

// Who measures the gauge: most are the Irrigation Department's (ArcGIS, hourly); the extra gauges come from HMIS (the
// Department's own sensor network, 10-15 min) or RiverNet (the DMC's sensor network run by Leecom SCADA, 1 min). The
// markup credits the right one and links the source feed only where one exists for that gauge.
const GAUGE_SOURCE = {
  arcgis: { creator: { "@type": "Organization", name: "Department of Irrigation, Sri Lanka", url: "https://www.irrigation.gov.lk" }, basedOn: "https://www.irrigation.gov.lk/", cadence: "Hourly" },
  hmis: { creator: { "@type": "Organization", name: "Irrigation Department HMIS, Sri Lanka", url: "https://hmis.gov.lk" }, basedOn: "https://hmis.gov.lk/", cadence: "Frequent (sensor)" },
  rivernet: { creator: { "@type": "Organization", name: "RiverNet – Disaster Management Centre / Leecom SCADA", url: "https://rivernet.lk" }, basedOn: "https://rivernet.lk/", cadence: "Frequent (sensor)" },
} as const;

function datasetLd(station: string, basin: string, stations: Station[], canonical: string, lang: Locale, modified?: number | null, source?: "arcgis" | "hmis" | "rivernet") {
  const src = GAUGE_SOURCE[source ?? "arcgis"];
  const s = stations.find((x) => x.station === station);
  // the window ends at the newest reading, not at render time
  const end = modified ? new Date(modified) : new Date();
  const start = new Date(end.getTime() - 7 * 86_400_000);
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const name = stationDisplayName(station);
  return {
    "@context": "https://schema.org",
    "@type": "Dataset",
    name: `${name} river gauge water level (${basin.trim()})`,
    description: `${src.cadence} water-level readings at the ${name} gauge on the ${basin.trim()}, Sri Lanka, with alert, minor flood and major flood levels and a next-hour forecast. Last 7 days. Shown in feet.`,
    url: `${SITE}${canonical}`,
    inLanguage: lang,
    isAccessibleForFree: true,
    // Google's Dataset rich result only accepts Organization/Person for creator.
    // license: the agencies publish no licence text; this page states the sources and terms.
    license: "https://waterlevels.lk/about#data-sources",
    creator: src.creator,
    publisher: publisherLd(),
    isBasedOn: src.basedOn,
    ...(modified ? { dateModified: new Date(modified).toISOString() } : {}),
    temporalCoverage: `${day(start)}/${day(end)}`,
    variableMeasured: [
      { "@type": "PropertyValue", name: "River water level", unitText: "feet" },
      { "@type": "PropertyValue", name: "Next-hour river level forecast (expected level and range in about one hour)", unitText: "feet" },
      { "@type": "PropertyValue", name: "Alert, minor flood and major flood levels", unitText: "feet" },
    ],
    ...(s && Number.isFinite(s.latitude) && Number.isFinite(s.longitude)
      ? {
          spatialCoverage: {
            "@type": "Place",
            name: `${name}, ${basin.trim()}`,
            geo: { "@type": "GeoCoordinates", latitude: s.latitude, longitude: s.longitude },
          },
        }
      : {}),
    distribution: [
      {
        "@type": "DataDownload",
        name: "Current level, flood marks and next-hour forecast (JSON)",
        encodingFormat: "application/json",
        contentUrl: `${SITE}/api/levels?station=${encodeURIComponent(stationSlug(station))}`,
      },
      ...((source ?? "arcgis") === "arcgis"
        ? [
            {
              "@type": "DataDownload",
              name: "Hourly readings, source service (JSON)",
              encodingFormat: "application/json",
              contentUrl: `${ARCGIS_GAUGES}?where=${encodeURIComponent(`gauge='${station}'`)}&outFields=*&orderByFields=CreationDate+DESC&f=json`,
            },
          ]
        : []),
      { "@type": "DataDownload", name: "Archive of past readings", encodingFormat: "application/x-ndjson", contentUrl: DATA_BRANCH },
    ],
  };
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
