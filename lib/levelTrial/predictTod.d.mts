// Types of the GENERATED lib/levelTrial/predictTod.mjs (research/forecast-lab/port/lvl-lin-d4-tod/gen.mjs): predict.mjs plus the Peradeniya daily-cycle column.
import type { PredictInput, PredictResult, Series } from "./predict.mjs";

export const HOUR: number;
export const VERSION: string;
export const MODEL_SCHEMA: string;
export const TOD_COL: string;
export const RECENT_DAYS: number;
export const RECENT_MIN_COUNT: number;
export function recentProfile(ser: Series, t: number, k: number): { prof: number[]; counts: number[]; slots: number };
export type TodPredictResult = PredictResult & { tod: { slots: number; prof: number[] } | null };
export function predict(model: unknown, inp: PredictInput): TodPredictResult;
export function prepare(model: unknown): unknown;
export function labRound(x: number): number;
