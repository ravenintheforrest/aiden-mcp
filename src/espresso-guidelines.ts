/**
 * espresso_guidelines: coffee characteristics -> a starting Espresso Series 1
 * pressure profile plus the reasoning behind it.
 *
 * Deterministic on purpose: the same coffee always gets the same starting
 * point, and every adjustment says why. Baselines follow the shapes of
 * Fellow's built-in ES1 profiles (light / medium / dark roast, classic 9 bar,
 * lever, modern arc, turbo); adjustments are standard espresso practice.
 * Once real shots disagree, the shot wins: dial in from tasting, one change
 * at a time.
 */

import type { EspressoFields } from "./espresso-validation.js";

export type Roast = "light" | "medium-light" | "medium" | "medium-dark" | "dark";
export type Style = "auto" | "classic" | "lever" | "modern" | "turbo";
export type Goal =
  | "balanced"
  | "sweeter"
  | "brighter"
  | "more body"
  | "less sour"
  | "less bitter"
  | "more clarity"
  | "for milk";

export interface EspressoGuidelineInput {
  roast?: Roast;
  process?: string;
  elevation?: string;
  tasting_notes?: string[];
  is_blend?: boolean;
  is_decaf?: boolean;
  goal?: Goal;
  style?: Style;
  /** Bloom temperature from the user's Aiden profile for this coffee, as a density/solubility hint. */
  aiden_temp_c?: number;
  dose_g?: number;
}

export interface EspressoGuidelines {
  style: Exclude<Style, "auto">;
  profile: EspressoFields;
  why: string[];
  dial_in: string[];
  warnings: string[];
}

const SHAPES: Record<Exclude<Style, "auto">, Pick<EspressoFields, "pre_infusion" | "pre_infusion_seconds" | "pre_infusion_bar" | "pre_infusion_flow" | "stages" | "ramp_down" | "ramp_down_seconds" | "ramp_down_end_bar" | "ratio">> = {
  // Flat 9 bar: the reference shot. Forgiving, body-forward.
  classic: {
    ratio: 2,
    pre_infusion: true,
    pre_infusion_seconds: 5,
    pre_infusion_bar: 3,
    pre_infusion_flow: 4.5,
    stages: [{ duration: 25, pressure: 9 }],
    ramp_down: false,
  },
  // Long soak, full pressure, then a falling tail like a spring lever. Sweet, round, low harshness.
  lever: {
    ratio: 2,
    pre_infusion: true,
    pre_infusion_seconds: 10,
    pre_infusion_bar: 3,
    pre_infusion_flow: 4,
    stages: [{ duration: 18, pressure: 9 }],
    ramp_down: true,
    ramp_down_seconds: 8,
    ramp_down_end_bar: 5,
  },
  // Gentle start, peak, then a stepped decline. Clarity for light, fruity coffees.
  modern: {
    ratio: 2.5,
    pre_infusion: true,
    pre_infusion_seconds: 8,
    pre_infusion_bar: 2,
    pre_infusion_flow: 4,
    stages: [
      { duration: 8, pressure: 8.5 },
      { duration: 8, pressure: 7 },
      { duration: 8, pressure: 6 },
    ],
    ramp_down: false,
  },
  // Coarse, low pressure, long ratio, short time. High extraction without bitterness on very light roasts.
  turbo: {
    ratio: 3,
    pre_infusion: false,
    stages: [{ duration: 17, pressure: 6 }],
    ramp_down: false,
  },
};

const ROAST_TEMP: Record<Roast, number> = {
  light: 94,
  "medium-light": 93,
  medium: 92,
  "medium-dark": 90,
  dark: 88,
};

function parseElevation(s?: string): number | null {
  if (!s) return null;
  const nums = (s.replace(/,/g, "").match(/\d{3,4}/g) ?? []).map(Number);
  if (!nums.length) return null;
  const avg = nums.reduce((a, b) => a + b, 0) / nums.length;
  return /ft|feet|'/i.test(s) ? avg * 0.3048 : avg;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const half = (v: number) => Math.round(v * 2) / 2;

export function espressoGuidelines(input: EspressoGuidelineInput): EspressoGuidelines {
  const why: string[] = [];
  const warnings: string[] = [];
  const process = (input.process ?? "").toLowerCase();
  const notes = (input.tasting_notes ?? []).map((n) => n.toLowerCase());
  const goal: Goal = input.goal ?? "balanced";

  // ---- Roast: explicit, else guessed from Aiden temp / notes ----
  let roast: Roast | undefined = input.roast;
  if (!roast && input.aiden_temp_c != null) {
    roast = input.aiden_temp_c >= 97 ? "light" : input.aiden_temp_c >= 95 ? "medium-light" : input.aiden_temp_c >= 92 ? "medium" : "medium-dark";
    why.push(`No roast given; the ${input.aiden_temp_c}°C Aiden profile reads as ${roast}.`);
  }
  if (!roast) {
    const dark = notes.some((n) => /chocolate|cocoa|caramel|molasses|smok|toast|nut/.test(n));
    const bright = notes.some((n) => /berry|citrus|lemon|floral|jasmine|stone fruit|peach|tea|lime|bergamot/.test(n));
    roast = bright && !dark ? "light" : dark && !bright ? "medium-dark" : "medium";
    why.push(`No roast given; tasting notes suggest ${roast}.`);
  }

  // ---- Shape ----
  let style: Exclude<Style, "auto">;
  if (input.style && input.style !== "auto") {
    style = input.style;
  } else if (goal === "for milk" || roast === "dark" || roast === "medium-dark") {
    style = roast === "dark" ? "lever" : "classic";
  } else if (roast === "light") {
    style = goal === "more body" ? "lever" : "modern";
  } else if (roast === "medium-light") {
    style = goal === "more clarity" || goal === "brighter" ? "modern" : "lever";
  } else {
    style = goal === "more clarity" ? "modern" : goal === "more body" || input.is_blend ? "classic" : "lever";
  }
  const shape = structuredClone(SHAPES[style]);
  why.push(
    {
      classic: "Classic flat 9 bar: forgiving and body-forward, the right base for blends, milk drinks and darker roasts.",
      lever: "Lever shape: long soak, full pressure, then a falling tail. Rounds out sweetness and trims harsh late extraction.",
      modern: "Modern stepped decline: a gentle peak then falling pressure keeps light, fruity coffees clear instead of sour-harsh.",
      turbo: "Turbo: coarse grind, 6 bar, 1:3 in under 20 s. High extraction for very light roasts without bitterness.",
    }[style],
  );

  // ---- Temperature ----
  let temp = ROAST_TEMP[roast];
  if (/natural|anaerobic|carbonic|co-?ferment|thermal|infused/.test(process)) {
    temp -= 1;
    why.push("Natural/anaerobic process: 1°C cooler so the fruit stays clean and boozy notes don't go harsh.");
  } else if (/washed|wet/.test(process) && (roast === "light" || roast === "medium-light")) {
    why.push("Washed and light: keep it hot; dense washed coffees need the heat to avoid sourness.");
  }
  const elev = parseElevation(input.elevation);
  if (elev != null && elev >= 1900 && roast !== "dark") {
    temp += 1;
    why.push(`Grown high (~${Math.round(elev)} m): denser bean, 1°C hotter and a longer soak.`);
    if (shape.pre_infusion && shape.pre_infusion_seconds != null) shape.pre_infusion_seconds += 2;
  }
  if (input.is_decaf) {
    temp -= 2;
    why.push("Decaf extracts fast and turns bitter easily: 2°C cooler, expect to grind coarser.");
  }

  // ---- Goal ----
  let ratio = shape.ratio ?? 2;
  switch (goal) {
    case "sweeter":
      if (!shape.ramp_down) {
        shape.ramp_down = true;
        shape.ramp_down_seconds = 6;
        shape.ramp_down_end_bar = 5;
      }
      why.push("Sweeter: a falling tail cuts the bitter late extraction that masks sweetness.");
      break;
    case "brighter":
    case "more clarity":
      ratio += 0.5;
      why.push("More clarity: open the ratio 0.5 so acidity and aromatics separate.");
      break;
    case "more body":
      ratio -= 0.5;
      why.push("More body: tighten the ratio 0.5 for a thicker, more concentrated cup.");
      break;
    case "less sour":
      temp += 1;
      ratio += 0.25;
      why.push("Less sour: 1°C hotter and a slightly longer pull. Grinding finer is the bigger lever.");
      break;
    case "less bitter":
      temp -= 1.5;
      ratio -= 0.25;
      shape.stages = shape.stages!.map((s) => ({ ...s, pressure: Math.min(s.pressure, 8) }));
      why.push("Less bitter: 1.5°C cooler, slightly shorter pull, peak capped at 8 bar. Grinding coarser is the bigger lever.");
      break;
    case "for milk":
      ratio = Math.min(ratio, 2);
      why.push("For milk: 1:2 or tighter so the shot holds up in a latte or cortado.");
      break;
  }

  const wantedTemp = half(temp);
  temp = clamp(wantedTemp, 85, 94);
  if (wantedTemp > 94) {
    warnings.push("94°C is the ES1's maximum; if a light roast still tastes sour, grind finer or lengthen the ratio instead.");
  }
  ratio = clamp(half(ratio), 1, 5);

  const dose = clamp(input.dose_g ?? 18, 6, 30);
  const profile: EspressoFields = {
    dose,
    ratio,
    temperature: temp,
    adaptive: true,
    declining_temp: style === "lever" || (roast === "dark" && style !== "turbo"),
    transition: "smooth",
    ...shape,
  };

  const yieldG = Math.round(dose * ratio);
  const shotTime =
    (profile.pre_infusion ? profile.pre_infusion_seconds ?? 0 : 0) +
    profile.stages!.reduce((a, s) => a + s.duration, 0) +
    (profile.ramp_down ? profile.ramp_down_seconds ?? 0 : 0);

  const dial_in = [
    `Target: ${dose} g in, ${yieldG} g out, about ${shotTime} s from first contact.`,
    "Change one thing per shot, and grind first. Too fast and sour: grind finer. Too slow and bitter: grind coarser.",
    "Once the time is right, steer taste with temperature (±1°C) or ratio (±0.5).",
    "Thin and sour even at the right time: raise the temperature or open the ratio. Harsh and drying: cool it or cap peak pressure at 8 bar.",
    "Fresh roasts (under 7 days) gush and taste sharp; let the coffee rest 7-21 days before judging a profile.",
  ];
  if (style === "turbo") dial_in.splice(1, 0, "Turbo needs a much coarser grind than a classic shot; start coarse and expect a fast, pale pour.");

  return { style, profile, why, dial_in, warnings };
}
