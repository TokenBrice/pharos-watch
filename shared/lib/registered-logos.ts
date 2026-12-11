import registeredLogos from "../../data/logos.json";
import { SOCIAL_CARD_LOGO_PATH } from "./social-card/tokens";

/** Registered local public logo path for a canonical coin ID, if valid. */
export function getRegisteredLogoPath(id: string): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(registeredLogos, id)) return undefined;
  const candidate = (registeredLogos as Readonly<Record<string, string | undefined>>)[id];
  return typeof candidate === "string" && SOCIAL_CARD_LOGO_PATH.test(candidate) ? candidate : undefined;
}
