import { GroundRainLine } from "@/app/GroundRainLine";
import Link from "@/app/SiteLink";
import { Suspense } from "react";
import { connection } from "next/server";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { ogBase, ogImages } from "@/lib/seoMeta";
import { seoFor } from "@/lib/i18n/seo";
import { townAliases } from "@/lib/seoNames";
import { LifeBuoy } from "lucide-react";
import { placeBySlug, streetCardKind } from "@/lib/places";
import { loadTown, PAGE_BUDGET_MS } from "@/lib/townData";
import { ttFor } from "@/lib/i18n/town";
import { isLocale, pageAlternates, type Locale } from "@/lib/i18n/config";
import { getI18n } from "@/lib/i18n/server";
import { riverName } from "@/lib/i18n/format";
import { stationDisplayName } from "@/lib/displayName";
import { formatKm } from "@/lib/nearby";
import { YourRiver } from "@/app/flood/YourRiver";
import { getNational, type NationalStation } from "@/lib/arcgis";
import { StickyContext } from "@/app/StickyContext";
import { colomboTime, tierLabel } from "@/app/tierUi";
import { formatLevel } from "@/lib/units";
import { basinPath } from "@/lib/slug";
import { FloodReport } from "@/app/flood/FloodReport";
import { AccuracyFeedback } from "@/app/feedback/AccuracyFeedback";
import { SpotNudge } from "@/app/feedback/SpotNudge";
import { SpotCard } from "@/app/feedback/SpotCard";
import { fbFor } from "@/lib/i18n/feedback";
import { LowSpot } from "@/app/flood/LowSpot";
import { ColomboBlock, basinCanalHigh } from "@/app/colombo/ColomboBlock";
import { StreetNotes } from "@/app/colombo/StreetNotes";
import { getCanals } from "@/lib/curw";
import { basinOfTown } from "@/lib/colombo";
import { d1Configured } from "@/lib/d1";
import { MyStreetLevel } from "@/app/flood/MyStreetLevel";
import { TownRain } from "@/app/flood/TownRain";
import { RainMapLink } from "@/app/rain/RainMapLink";
import { TownVerdict } from "@/app/flood/TownVerdict";
import { getTownPeople } from "@/lib/townPeople";
import { getLearned, streetLevelOf, streetRainLevel } from "@/lib/learned";
import { AnswerLine, JsonLd } from "@/app/Answer";
import { NextHourFaq } from "@/app/NextHour";
import { townAnswer, townFaq } from "@/lib/answers";
import { assessTown } from "@/lib/townRisk";
import { breadcrumbLd, placeLd, webPageLd } from "@/lib/seo";
import { RiverMap } from "@/app/RiverMap";
import { RiverReservoirs } from "@/app/reservoirs/RiverReservoirs";
import { TownFloodMap } from "@/app/flood/OfficialFloodMap";
import { Flood3dInline } from "@/app/flood/Flood3dInline";
import { EmbedLink } from "@/app/EmbedLink";
import { FLOOD3D_TOWNS } from "@/lib/flood3dCoverage";

// Town pages are rendered per request and CDN-cached for 60 s (proxy.ts), never at build time: a build that had
// to fetch rain, gauges and warnings for 135 towns would depend on every upstream being up, and an ISR render
// would wait for every Suspense boundary before the first byte.
import { SITE } from "@/lib/seo";

type Params = { params: Promise<{ lang: string; town: string }> };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { lang, town } = await params;
  const place = placeBySlug(town);
  if (!isLocale(lang) || !place) return {};
  const alternates = pageAlternates(lang, `/flood/${place.slug}`);
  const gauge = place.stations[0] ? stationDisplayName(place.stations[0]) : null;
  const sf = seoFor(lang);
  const title = sf("town.title", { town: place.name });
  const description = gauge ? sf("town.desc", { town: place.name, gauge }) : sf("town.descNoGauge", { town: place.name });
  return {
    title: { absolute: title },
    description,
    alternates,
    openGraph: { ...ogBase(lang), title, description, url: `${SITE}${alternates.canonical}`, type: "website", images: ogImages("town", place.slug, lang) },
    twitter: { card: "summary_large_image", title, description, images: ogImages("town", place.slug, lang).map((i) => i.url) },
  };
}

export default async function TownPage({ params }: Params) {
  await connection();
  const { lang: rawLang, town } = await params;
  if (!isLocale(rawLang)) notFound();
  const lang: Locale = rawLang;
  const place = placeBySlug(town);
  if (!place) notFound();

  const { t, p } = getI18n(lang);
  const tt = ttFor(lang);
  // canal levels (our D1 archive of CUrW / SLLDC, time-boxed) only for canal-area towns; fails soft to nothing
  const [data, canals] = await Promise.all([loadTown(place, undefined, { budgetMs: PAGE_BUDGET_MS }), basinOfTown(place.slug) ? getCanals() : Promise.resolve(null)]);
  const g = data.gauge;
  // what people near the town answered today: counts only, hidden below K_MIN, fails soft (lib/townPeople.ts)
  const [people, learned] = await Promise.all([getTownPeople(place.slug, g && g.km < 1.5 ? g.name : ""), getLearned()]);
  const national = await getNational().catch(() => [] as NationalStation[]); // already cached by loadTown
  const canonical = p(`/flood/${place.slug}`);
  const serverNow = data.input.now;

  // One-sentence answer, from the same estimate the verdict card shows (the visitor's own street level is not part of it).
  const risk = assessTown(data.input, null);
  const toneKey = `tone.${risk.tone}` as Parameters<typeof tt>[0];
  const km = g ? formatKm(g.km, t) : "";
  const answer = townAnswer(lang, t, {
    town: place.name,
    tone: tt(toneKey),
    gauge: g ? { name: g.name, basin: g.basin, km, level: g.level, unit: g.unit, ts: g.ts } : null,
  });
  const mt = lang !== "en" ? t("common.machineTranslated") : undefined;

  const ld = [
    webPageLd({
      lang,
      path: `/flood/${place.slug}`,
      name: seoFor(lang)("town.title", { town: place.name }),
      description: answer,
      modified: g?.ts ?? serverNow,
      speakable: [".answer-line"],
    }),
    breadcrumbLd(
      [
        { name: t("crumb.home"), path: "/" },
        { name: tt("crumb"), path: "/flood" },
        { name: place.name, path: `/flood/${place.slug}` },
      ],
      lang,
    ),
    placeLd({
      name: place.name,
      url: SITE + canonical,
      lat: place.lat,
      lon: place.lon,
      containedIn: `${place.district} District, Sri Lanka`,
    }),
  ];

  // the bar shows the same step as the town's own verdict card (official steps; "watch" reads Normal), so the two never disagree
  // (27 Oct: Wellampitiya's card said Alert from the Irrigation Department's Kelani warning while the bar said Normal)
  const gTier = risk.tone === "stale" ? null : risk.tone;
  const streetLikely = !!place.rainZone && data.input.streetRain != null && risk.lowSpot?.level === "likely";
  const lowSpotCard = <LowSpot slug={place.slug} town={place.name} mm={data.input.streetRain ? data.input.streetRain.mm24h : null} level={streetRainLevel({ base: risk.lowSpot?.level ?? null, mm24h: data.input.streetRain ? data.input.streetRain.mm24h : null, zone: place.rainZone }, learned)} canalHigh={basinCanalHigh(place.slug, canals)} kind={streetCardKind(place)} />;
  return (
    <main className="min-h-screen bg-gradient-to-b from-slate-50 to-white dark:from-slate-950 dark:to-slate-900 text-slate-900 dark:text-slate-100">
      <div className="max-w-4xl mx-auto px-4 sm:px-6 py-6 sm:py-10">
        <JsonLd graph={ld} />

        <StickyContext
          label={t("sticky.label")}
          backLabel={t("sticky.back")}
          crumbs={[{ label: tt("crumb"), href: p("/flood") }, { label: place.name }]}
          pill={gTier ? { label: tierLabel(t, gTier === "watch" ? "normal" : gTier), tier: gTier === "watch" ? "normal" : gTier } : undefined}
          bits={g && g.level != null ? [formatLevel(g.level, g.unit), ...(g.ts ? [colomboTime(g.ts, t)] : [])] : []}
          chip={streetLikely ? t("sticky.street") : undefined}
        />

        <nav className="text-xs text-slate-500 dark:text-slate-400 mb-3">
          <Link href={p("/")} className="hover:underline inline-block py-3 -my-3">{t("crumb.home")}</Link>{" "}
          <span aria-hidden>›</span>{" "}
          <Link href={p("/flood")} className="hover:underline inline-block py-3 -my-3">{tt("crumb")}</Link>{" "}
          <span aria-hidden>›</span>{" "}
          <span className="text-slate-700 dark:text-slate-300">{place.name}</span>
        </nav>

        <header className="mb-4 sm:mb-5">
          <h1 className="text-xl sm:text-2xl md:text-3xl font-semibold tracking-tight">{seoFor(lang)("town.h1", { town: place.name })}</h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            {place.name === place.district ? place.district : tt("h1sub", { town: place.name, district: place.district })}
            {lang === "en" && townAliases(place).length > 0 && ` · ${seoFor(lang)("town.also", { list: townAliases(place).join(", ") })}`}
          </p>
          <AnswerLine text={answer} note={mt} />
          {d1Configured() && <SpotNudge label={fbFor(lang)("fb.spotNudge")} />}
        </header>

        <TownVerdict
          townName={place.name}
          input={data.input}
          gauge={g && { station: g.station, name: g.name, basin: g.basin, km: g.km, unit: g.unit, thresholds: g.thresholds, level: g.level, ts: g.ts, next24: g.next24 }}
          office={data.office}
          serverNow={serverNow}
          href={canonical}
          people={people}
        />

        <YourRiver primary={data.input.primary} secondary={data.input.secondary} townTone={risk.tone} national={national} lang={lang} t={t} tt={tt} p={p} />

        {/* Colombo-area notes under the verdict (canals still high / rain measured nearby); notes only, calm tones only, fail soft */}
        {basinOfTown(place.slug) && (
          <Suspense key={`street-notes-${place.slug}`} fallback={null}>
            <StreetNotes lang={lang} tone={risk.tone} lat={place.lat} lon={place.lon} slug={place.slug} />
          </Suspense>
        )}

        {/* heavy rain on a canal-flood town: the street-water card first (state + one switch), then ask about the street while people are looking (answers tune the street rule) */}
        {place.rainZone && data.input.streetRain !== undefined && risk.lowSpot && lowSpotCard}
        {d1Configured() && risk.lowSpot && <FloodReport slug={place.slug} town={place.name} urgent />}

        {d1Configured() && g && <AccuracyFeedback page="town" town={place.slug} station={g.station} name={place.name} tone={risk.tone} spot={{ lat: place.lat, lon: place.lon }} />}
        {d1Configured() && !g && <SpotCard lat={place.lat} lon={place.lon} page="town" target={place.slug} />}

        {g && <MyStreetLevel station={g.station} name={g.name} unit={g.unit} level={g.level} learned={streetLevelOf(learned, g.station)} />}

        <Suspense key={`ground-${place.slug}`} fallback={null}>
          <GroundRainLine lang={lang} lat={place.lat} lon={place.lon} className="mt-4" />
        </Suspense>
        <TownRain lang={lang} town={place.name} rain={data.rain} reason={data.rainReason} sat={data.rainSat} />
        <p className="mt-2"><RainMapLink lang={lang} /></p>
        {place.rainZone && data.input.streetRain !== undefined && !risk.lowSpot && lowSpotCard}
        <ColomboBlock lang={lang} slug={place.slug} now={serverNow} canals={canals} />

        {/* Hidden until the site can save answers (CLOUDFLARE_API_TOKEN set), so nobody sees an error. */}
        {d1Configured() && !risk.lowSpot && <FloodReport slug={place.slug} town={place.name} />}

        {g && (
          <div className="mt-4">
            <Suspense fallback={null}>
              <RiverMap lang={lang} basin={g.basin} focusStation={g.station} focusTown={place.name} />
            </Suspense>
          </div>
        )}

        {g && (
          <Suspense fallback={null}>
            <RiverReservoirs lang={lang} basin={g.basin} station={g.station} />
          </Suspense>
        )}

        {/* the unlisted 3D flood test map, only for towns inside its calibrated area (scripts/flood3d/town-coverage.mjs); loads when the card scrolls near the viewport */}
        {FLOOD3D_TOWNS.has(place.slug) && (
          <Flood3dInline title={tt("f3d.title")} lead={tt("f3d.lead")} mapLabel={tt("f3d.frame", { town: place.name })} lat={place.lat} lon={place.lon} lang={lang} slug={place.slug} town={place.name} survey={{ href: `${lang === "en" ? "" : `/${lang}`}/flood-survey?ll=${place.lon.toFixed(4)},${place.lat.toFixed(4)},16.5,55`, label: tt("f3d.survey") }} />
        )}

        <TownFloodMap lang={lang} town={place.name} lat={place.lat} lon={place.lon} basin={g?.basin ?? null} />

        <p className="mt-8 text-center">
          <EmbedLink lang={lang} widget="town" id={place.slug} />
          <Link
            href={p(g ? `/help?station=${encodeURIComponent(g.station)}` : "/help")}
            className="inline-flex items-center gap-1.5 min-h-11 px-2 text-sm text-slate-600 dark:text-slate-400 hover:text-sky-700 dark:hover:text-sky-300 hover:underline rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500"
          >
            <LifeBuoy className="size-4" aria-hidden /> {tt("sec.helpLink")}
          </Link>
        </p>
        <Suspense key={`faq-${place.slug}`} fallback={null}>
          <NextHourFaq
            lang={lang}
            basin={g?.basin ?? null}
            build={(m) =>
              townFaq(lang, place.name, answer, g ? { name: g.name, km } : null, g ? { basin: g.basin, station: g.station, nh: m?.[g.station] ?? null } : null)
            }
            note={mt}
          />
        </Suspense>
        {g && (
          <p className="mt-2 text-center text-xs text-slate-500 dark:text-slate-400">
            <Link href={p(basinPath(g.basin))} className="hover:underline">{riverName(g.basin, lang)}</Link> · {tt("foot.sources")}
          </p>
        )}
      </div>
    </main>
  );
}
