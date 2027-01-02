import { Effect } from "effect";
import { LifxInvalidRequest } from "./errors.ts";

/** User-facing HSBK: hue in degrees, saturation/brightness in percent, kelvin in K. */
export interface Hsbk {
  readonly hue: number;
  readonly saturation: number;
  readonly brightness: number;
  readonly kelvin: number;
}

export type ColorInput =
  | ({ readonly kind: "hsbk" } & Hsbk)
  | {
      readonly kind: "rgb";
      readonly red: number;
      readonly green: number;
      readonly blue: number;
      readonly kelvin?: number;
    }
  | {
      readonly kind: "temperature";
      readonly kelvin: number;
      readonly brightness: number;
    };

/** Wire HSBK as carried by LIFX packets. */
export interface WireHsbk {
  readonly hue: number;
  readonly saturation: number;
  readonly brightness: number;
  readonly kelvin: number;
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const inRange = (value: unknown, min: number, max: number): value is number =>
  isFiniteNumber(value) && value >= min && value <= max;

const hsbToHsv = (
  red: number,
  green: number,
  blue: number,
): { readonly hue: number; readonly saturation: number; readonly brightness: number } => {
  const r = red / 255;
  const g = green / 255;
  const b = blue / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let hue = 0;
  if (delta > 0) {
    if (max === r) hue = ((g - b) / delta) % 6;
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  return {
    hue,
    saturation: max === 0 ? 0 : (delta / max) * 100,
    brightness: max * 100,
  };
};

export const Color = {
  hsbk: (
    hue: number,
    saturation: number,
    brightness: number,
    kelvin = 3500,
  ): ColorInput => ({ kind: "hsbk", hue, saturation, brightness, kelvin }),
  rgb: (
    red: number,
    green: number,
    blue: number,
    kelvin?: number,
  ): ColorInput =>
    kelvin === undefined
      ? { kind: "rgb", red, green, blue }
      : { kind: "rgb", red, green, blue, kelvin },
  temperature: (kelvin: number, brightness: number): ColorInput => ({
    kind: "temperature",
    kelvin,
    brightness,
  }),
} as const;

export const resolveColor = (
  input: ColorInput,
  bulb?: string,
): Effect.Effect<WireHsbk, LifxInvalidRequest> =>
  Effect.gen(function* () {
    const fail = (field: string, reason: string) =>
      new LifxInvalidRequest({ ...(bulb === undefined ? {} : { bulb }), field, reason });
    let hsbk: Hsbk;
    if (input.kind === "hsbk") {
      if (!inRange(input.hue, 0, 360)) {
        return yield* Effect.fail(fail("color.hue", "hue must be between 0 and 360"));
      }
      if (!inRange(input.saturation, 0, 100)) {
        return yield* Effect.fail(fail("color.saturation", "must be between 0 and 100"));
      }
      if (!inRange(input.brightness, 0, 100)) {
        return yield* Effect.fail(fail("color.brightness", "must be between 0 and 100"));
      }
      if (!inRange(input.kelvin, 1500, 9000)) {
        return yield* Effect.fail(fail("color.kelvin", "kelvin must be between 1500 and 9000"));
      }
      hsbk = input;
    } else if (input.kind === "rgb") {
      if (!inRange(input.red, 0, 255) || !inRange(input.green, 0, 255) || !inRange(input.blue, 0, 255)) {
        return yield* Effect.fail(fail("color.rgb", "red, green and blue must be between 0 and 255"));
      }
      const kelvin = input.kelvin ?? 3500;
      if (!inRange(kelvin, 1500, 9000)) {
        return yield* Effect.fail(fail("color.kelvin", "kelvin must be between 1500 and 9000"));
      }
      hsbk = { ...hsbToHsv(input.red, input.green, input.blue), kelvin };
    } else {
      if (!inRange(input.kelvin, 1500, 9000)) {
        return yield* Effect.fail(fail("color.kelvin", "kelvin must be between 1500 and 9000"));
      }
      if (!inRange(input.brightness, 0, 100)) {
        return yield* Effect.fail(fail("color.brightness", "must be between 0 and 100"));
      }
      hsbk = { hue: 0, saturation: 0, brightness: input.brightness, kelvin: input.kelvin };
    }
    return {
      hue: Math.round((hsbk.hue / 360) * 65536) % 65536,
      saturation: Math.round((hsbk.saturation / 100) * 65535),
      brightness: Math.round((hsbk.brightness / 100) * 65535),
      kelvin: Math.round(hsbk.kelvin),
    };
  });

export const decodeWireHsbk = (wire: WireHsbk): Hsbk => ({
  hue: (wire.hue * 360) / 65536,
  saturation: (wire.saturation * 100) / 65535,
  brightness: (wire.brightness * 100) / 65535,
  kelvin: wire.kelvin,
});

/** @deprecated internal validation helpers are exported for tests only. */
export const validateColor = (input: ColorInput, bulb?: string) =>
  resolveColor(input, bulb).pipe(Effect.mapError((error) => error));
