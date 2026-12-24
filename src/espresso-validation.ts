/**
 * Espresso Series 1 profile input, payload building and echo checks.
 *
 * Fellow validates ES1 writes with NestJS class-validator and
 * forbidNonWhitelisted: an unexpected field is a 400, not ignored. So the
 * payload is built from an allowlist, never by spreading a read profile.
 *
 * Server limits (from 400 messages, see ehthayer/curvia FELLOW_API.md):
 *   temperature 50-94 °C, dose 6-30 g, ratio <= 5, grindSize <= 10,
 *   stage pressure <= 9 bar, stage duration <= 120 s, up to 10 stages,
 *   pre-infusion hold pressure whole bar 1-9, fill flow 1-6.5 ml/s.
 */

import { z } from "zod";

import { boolish } from "./validation.js";
import type { EspressoProfile } from "./fellow-api.js";

export const ESPRESSO_STAGE_MAX = 10;

export const stageSchema = z.object({
  duration: z.coerce.number().min(1).max(120).describe("Stage length in seconds (1-120)."),
  pressure: z.coerce.number().min(0).max(9).describe("Target pressure in bar (0-9)."),
});

/** Every field optional: create fills defaults, update merges onto the current profile. */
export const espressoFieldsSchema = z.object({
  title: z.string().min(1).max(50).optional().describe("Name shown on the machine. Plain ASCII; accents are stripped."),
  roaster: z.string().max(80).optional().describe("Roaster name, e.g. 'Counter Culture'."),
  notes: z.string().max(500).optional().describe("Free-text notes shown with the profile."),
  dose: z.coerce.number().min(6).max(30).optional().describe("Coffee in, grams (6-30). Most shots use 18."),
  ratio: z.coerce
    .number()
    .min(1)
    .max(5)
    .optional()
    .describe("Yield as a multiple of dose: 2 = 1:2 (18 g in, 36 g out). 1-5; the app steps by 0.5."),
  temperature: z.coerce.number().min(50).max(94).optional().describe("Brew temperature °C (50-94; 94 is the machine's max)."),
  grind_size: z.coerce
    .number()
    .min(0)
    .max(10)
    .optional()
    .describe("Grind number saved with the profile, on Fellow's own 0-10 scale (fractions ok). Fellow's profiles mostly sit at 0-2. It is a note for the user, not a setting on a Niche/Ode/etc."),
  adaptive: boolish.optional().describe("Let the machine adapt the shot in real time to land the target yield."),
  declining_temp: boolish.optional().describe("Let temperature fall across the shot."),
  transition: z.enum(["smooth", "fast"]).optional().describe("How pressure moves between stages. Default smooth."),
  pre_infusion: boolish.optional().describe("Enable pre-infusion (low-pressure wetting before the main stages)."),
  pre_infusion_seconds: z.coerce.number().min(1).max(120).optional().describe("Pre-infusion length, seconds."),
  pre_infusion_bar: z.coerce.number().int().min(1).max(9).optional().describe("Pre-infusion hold pressure, whole bar 1-9."),
  pre_infusion_flow: z.coerce.number().min(1).max(6.5).optional().describe("Pre-infusion fill flow, ml/s (1-6.5)."),
  stages: z
    .array(stageSchema)
    .min(1)
    .max(ESPRESSO_STAGE_MAX)
    .optional()
    .describe("Ordered pressure stages after pre-infusion, e.g. [{duration:15,pressure:9},{duration:12,pressure:6}]."),
  ramp_down: boolish.optional().describe("Enable a final ramp from the last stage's pressure down to ramp_down_end_bar."),
  ramp_down_seconds: z.coerce.number().min(1).max(120).optional().describe("Ramp-down length, seconds."),
  ramp_down_end_bar: z.coerce.number().min(0).max(9).optional().describe("Pressure at the end of the ramp, bar."),
});

export type EspressoFields = z.infer<typeof espressoFieldsSchema>;

/** Defaults for a new profile: Fellow's Classic shape (18 g, 1:2, 93 °C, 5 s PI at 3 bar, 25 s at 9 bar). */
const DEFAULTS: Required<Omit<EspressoFields, "title" | "roaster" | "notes">> = {
  dose: 18,
  ratio: 2,
  temperature: 93,
  grind_size: 1,
  adaptive: false,
  declining_temp: false,
  transition: "smooth",
  pre_infusion: true,
  pre_infusion_seconds: 5,
  pre_infusion_bar: 3,
  pre_infusion_flow: 4.5,
  stages: [{ duration: 25, pressure: 9 }],
  ramp_down: false,
  ramp_down_seconds: 5,
  ramp_down_end_bar: 6,
};

/** The ES1 draws characters it lacks as boxes, so text goes as plain ASCII. */
export function toMachineText(text: string): string {
  if (!/[^\x20-\x7e\n]/.test(text)) return text;
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014\u2212\u00b7\u2022]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\u00df/g, "ss")
    .replace(/[^\x20-\x7e\n]/g, "")
    .replace(/ {2,}/g, " ")
    .trim();
}

/** Turn a wire profile into our field names (used to merge updates). */
export function fieldsFromWire(p: EspressoProfile): EspressoFields {
  return {
    title: p.title ?? undefined,
    roaster: p.roasterName ?? undefined,
    notes: p.notes ?? undefined,
    dose: p.dose,
    ratio: p.ratio,
    temperature: p.temperature,
    grind_size: p.grindSize,
    adaptive: p.adaptive,
    declining_temp: p.decliningTemp ? p.decliningTemp === "on" : undefined,
    transition: p.transition === "fast" ? "fast" : p.transition === "smooth" ? "smooth" : undefined,
    pre_infusion: p.preInfusionEnabled,
    pre_infusion_seconds: p.preInfusionDuration ?? undefined,
    pre_infusion_bar: p.preInfusionHoldPressure ?? undefined,
    pre_infusion_flow: p.preInfusionFillFlowRate ?? undefined,
    stages: p.infusion?.length ? p.infusion.map((s) => ({ duration: s.duration, pressure: s.pressure })) : undefined,
    ramp_down: p.rampDownEnabled,
    ramp_down_seconds: p.rampDownDuration ?? undefined,
    ramp_down_end_bar: p.rampDownEndPressure ?? undefined,
  };
}

/** Allowlisted wire payload. `base` supplies anything `input` leaves out. */
export function buildEspressoPayload(input: EspressoFields, base: EspressoFields = {}): Record<string, unknown> {
  const pick = <K extends keyof EspressoFields>(k: K) =>
    (input[k] ?? base[k] ?? (DEFAULTS as Partial<EspressoFields>)[k]) as NonNullable<EspressoFields[K]>;

  const title = input.title ?? base.title;
  if (!title) throw new Error("A profile needs a title.");
  const preOn = pick("pre_infusion");
  const rampOn = pick("ramp_down");
  const stages = pick("stages");

  return {
    title: toMachineText(title).slice(0, 50),
    roasterName: (input.roaster ?? base.roaster) ? toMachineText((input.roaster ?? base.roaster)!) : null,
    notes: toMachineText(input.notes ?? base.notes ?? ""),
    dose: pick("dose"),
    ratio: pick("ratio"),
    temperature: pick("temperature"),
    grindSize: pick("grind_size"),
    adaptive: pick("adaptive"),
    decliningTemp: pick("declining_temp") ? "on" : "off",
    transition: pick("transition"),
    preInfusionEnabled: preOn,
    // With pre-infusion off, Fellow resets non-null values to its defaults; null keeps it off.
    preInfusionDuration: preOn ? pick("pre_infusion_seconds") : null,
    preInfusionHoldPressure: preOn ? pick("pre_infusion_bar") : null,
    preInfusionFillFlowRate: preOn ? pick("pre_infusion_flow") : null,
    infusion: stages.map((s) => ({ duration: s.duration, pressure: s.pressure })),
    rampDownEnabled: rampOn,
    rampDownDuration: rampOn ? pick("ramp_down_seconds") : null,
    rampDownEndPressure: rampOn ? pick("ramp_down_end_bar") : null,
    folder: "custom",
  };
}

/** Problems the schema can't see on its own. */
export function checkEspressoPayload(p: Record<string, unknown>): string[] {
  const errs: string[] = [];
  const stages = p.infusion as { duration: number; pressure: number }[];
  if (p.rampDownEnabled && stages.length && (p.rampDownEndPressure as number) > stages[stages.length - 1].pressure) {
    errs.push("ramp_down_end_bar is higher than the last stage's pressure; a ramp-down should end lower.");
  }
  const total =
    (p.preInfusionEnabled ? (p.preInfusionDuration as number) : 0) +
    stages.reduce((a, s) => a + s.duration, 0) +
    (p.rampDownEnabled ? (p.rampDownDuration as number) : 0);
  if (total > 90) errs.push(`Total shot time is ${total}s; over 90s is almost certainly a mistake.`);
  return errs;
}

/** Key-order-independent JSON (Fellow echoes stages as {pressure,duration}). */
function canon(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)))
      : x,
  );
}

/** Fields Fellow returned with different values than we sent. */
export function diffEspressoEcho(sent: Record<string, unknown>, got: EspressoProfile): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(sent)) {
    if (k === "folder" || k === "settingsVersion") continue;
    const g = (got as Record<string, unknown>)[k];
    if (g === undefined) continue; // not echoed; can't judge
    if (canon(g) !== canon(v) && !(v == null && g == null)) {
      out.push(`${k}: sent ${JSON.stringify(v)}, saved ${JSON.stringify(g)}`);
    }
  }
  return out;
}

/** One line per profile for listings. */
export function describeEspresso(p: EspressoProfile): string {
  const parts: string[] = [];
  if (p.dose != null && p.ratio != null) parts.push(`${p.dose}g → ${Math.round(p.dose * p.ratio * 10) / 10}g (1:${p.ratio})`);
  if (p.temperature != null) parts.push(`${p.temperature}°C`);
  if (p.preInfusionEnabled) parts.push(`PI ${p.preInfusionDuration}s @${p.preInfusionHoldPressure}bar`);
  if (p.infusion?.length) parts.push(p.infusion.map((s) => `${s.pressure}bar×${s.duration}s`).join(" → "));
  if (p.rampDownEnabled) parts.push(`ramp to ${p.rampDownEndPressure}bar over ${p.rampDownDuration}s`);
  if (p.grindSize != null) parts.push(`grind ${p.grindSize}`);
  return parts.join(", ");
}

export function espressoOrigin(p: EspressoProfile): "factory" | "drop" | "custom" {
  if (p.isDefaultProfile === true) return "factory";
  const f = String(p.folder ?? "").toLowerCase();
  if (f === "custom") return "custom";
  if (f === "drops") return "drop";
  return "factory"; // unknown folders fail closed: never edit them
}
