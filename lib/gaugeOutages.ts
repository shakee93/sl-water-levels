// Known gaps in a gauge's readings, hand-curated, explained on the gauge page so a visitor reading the chart knows a straight line
// across the gap is not data. Shown from the gap's start until `showUntil` (about a day after it ended: older, it reads as news about whatever the river is doing now); while the gauge is still silent the note says so. Add an entry when a gap is worth explaining; old entries just stop showing.

export type GaugeOutage = {
  station: string;
  /** Last reading before the gap (UTC ms). */
  from: number;
  /** First reading after it (UTC ms); null while the gauge is still silent. */
  to: number | null;
  /** Stop showing the note after this (UTC ms). */
  showUntil: number;
  en: string;
  si: string;
  ta: string;
};

const DAY = 86_400_000;

export const GAUGE_OUTAGES: GaugeOutage[] = [
  {
    // Archive (data:forecasts/2026/2026-12-10.readings.json): 5.71 m at 18:09 SLT on 9 Dec and still rising ~0.03 m/h, then nothing until
    // 5.11 m at 17:10 SLT on 10 Dec. ArcGIS and HMIS both had the gap. The crest fell inside it: we do not know how high it went.
    station: "Manampitiya",
    from: Date.UTC(2026, 11, 9, 12, 39),
    to: Date.UTC(2026, 11, 10, 11, 40),
    showUntil: Date.UTC(2026, 11, 10, 11, 40) + 1 * DAY, // a week was too long: on 13 Dec a new flood was under way and the old gap note read as news
    en: "No readings came from this gauge between 6:09 pm on 9 December and 5:10 pm on 10 December. The river was still rising when it stopped (18.7 ft) and was falling when it came back (16.8 ft), so the flood's highest point is not in the record and may have been higher.",
    si: "දෙසැම්බර් 9 සවස 6:09 සිට දෙසැම්බර් 10 සවස 5:10 දක්වා මෙම මිනුම් ස්ථානයෙන් කියවීම් නොලැබුණි. නැවතුණු විට ගඟ තවමත් ඉහළ යමින් තිබූ අතර (අඩි 18.7) නැවත ආරම්භ වූ විට පහළ බසිමින් තිබුණි (අඩි 16.8). එබැවින් ගංවතුරේ ඉහළම මට්ටම වාර්තාවේ නැති අතර එය මීට වඩා ඉහළ වන්නට ඇත. (කෙටුම්පත් පරිවර්තනය)",
    ta: "டிசம்பர் 9 மாலை 6:09 முதல் டிசம்பர் 10 மாலை 5:10 வரை இந்த அளவீட்டு நிலையத்திலிருந்து அளவீடுகள் வரவில்லை. நின்றபோது ஆறு இன்னும் உயர்ந்துகொண்டிருந்தது (18.7 அடி), மீண்டும் வந்தபோது இறங்கிக்கொண்டிருந்தது (16.8 அடி). எனவே வெள்ளத்தின் உச்ச மட்டம் பதிவில் இல்லை, அது இதைவிட அதிகமாக இருந்திருக்கலாம். (வரைவு மொழிபெயர்ப்பு)",
  },
];

/** The gap note to show on this gauge's page now, or null. */
export function outageFor(station: string, now = Date.now()): GaugeOutage | null {
  return GAUGE_OUTAGES.find((o) => o.station === station && now >= o.from && now <= o.showUntil) ?? null;
}
