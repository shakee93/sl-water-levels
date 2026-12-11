import type { Locale } from "@/lib/i18n/config";
import { outageFor } from "@/lib/gaugeOutages";

/** A known gap in this gauge's readings (lib/gaugeOutages.ts), explained above the chart for about a week after it ends. */
export function GaugeOutageNote({ lang, station }: { lang: Locale; station: string }) {
  const o = outageFor(station);
  if (!o) return null;
  return (
    <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200" data-testid="gauge-outage">
      {o[lang]}
    </p>
  );
}
