import type { PredictInput, PredictResult } from "./predict.mjs";

export const TOD_GAUGES: string[];
export const TOD_VARIANT: string;
export const TOD_DEG_VARIANT: string;
export const TOD_HIST_H: number;
export const TOD_MIN_SLOTS: number;
export type TodRow = "calm" | "storm" | "thin" | "calm_refused" | "refused";
export type TodResult = PredictResult & { row: TodRow; tod?: { slots: number; prof: number[] } | null; slots?: number | null; calmReason?: string | null };
export function predictTod(d4Model: unknown, calmModel: unknown, inp: PredictInput, opts?: { minSlots?: number }): TodResult;
