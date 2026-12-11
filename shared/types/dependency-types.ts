import { z } from "zod";

export const DEPENDENCY_TYPE_VALUES = ["wrapper", "mechanism", "collateral"] as const;

export const DependencyTypeSchema = z.enum(DEPENDENCY_TYPE_VALUES);

/** Derived from the one value list so a new dependency type cannot miss the union. */
export type DependencyType = z.infer<typeof DependencyTypeSchema>;

const V9_MIN_PARENT_PCT = 99;

/** Sum in decimal percentage units. Older facts only retained fractions, so
 * shift those by two decimal places exactly, without guessing source digits. */
export function reserveWeightFromPercentages(percentages: readonly number[], fractions: readonly number[] = []): number {
  if (!percentages.every(Number.isFinite) || !fractions.every(Number.isFinite)) return NaN;
  if (percentages.length === 1 && fractions.length === 0) return percentages[0]! / 100;
  if (fractions.length === 1 && percentages.length === 0) return fractions[0]!;
  let total = 0n;
  let scale = 0;
  function add(value: number, shift: number) {
    const [mantissa, exponent] = value.toString().split("e");
    const [whole, fraction = ""] = mantissa!.split(".");
    const places = fraction.length - Number(exponent ?? 0) - shift;
    if (places > scale) {
      total *= 10n ** BigInt(places - scale);
      scale = places;
    }
    total += BigInt(whole! + fraction) * 10n ** BigInt(scale - places);
  }
  for (const pct of percentages) add(pct, 0);
  for (const weight of fractions) add(weight, 2);
  const weight = fractions.length === 0 ? Number(`${total}e-${scale}`) / 100 : Number(`${total}e-${scale + 2}`);
  // A shortfall smaller than one representable step can round up to the
  // threshold. Keep the numeric edge on the side proved by the exact sum.
  const roundedUp = weight === V9_MIN_PARENT_PCT / 100 &&
    total < BigInt(V9_MIN_PARENT_PCT) * 10n ** BigInt(scale);
  return roundedUp ? weight - Number.EPSILON / 2 : weight;
}

export function meetsV9ParentWeight(weight: number): boolean {
  return weight >= V9_MIN_PARENT_PCT / 100;
}

export const V9_DEPENDENCY_ECONOMIC_ROLE_VALUES = [
  "serial-claim",
  "basket-exposure",
  "exit-dependency",
  "control-operator",
  "oracle-nav",
] as const;

export type V9DependencyEconomicRole = (typeof V9_DEPENDENCY_ECONOMIC_ROLE_VALUES)[number];

export const V9DependencyEconomicRoleSchema = z.enum(V9_DEPENDENCY_ECONOMIC_ROLE_VALUES);

export function defaultV9DependencyEconomicRole(dependencyType: DependencyType): V9DependencyEconomicRole {
  return dependencyType === "collateral" ? "basket-exposure" : "serial-claim";
}
