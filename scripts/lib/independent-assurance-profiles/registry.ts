import type { IndependentAssuranceProduct } from "@shared/lib/independent-assurance";
import type { CompilerProfile } from "./shared";

import { PROFILE as AUDD } from "./audd";
import { PROFILE as AUDM } from "./audm";
import { PROFILE as AUDX } from "./audx";
import { PROFILE as AUSD } from "./ausd";
import { PROFILE as BRLA } from "./brla";
import { PROFILE as BRLV } from "./brlv";
import { PROFILE as CADD } from "./cadd";
import { PROFILE as EUROP } from "./europ";
import { PROFILE as FDUSD } from "./fdusd";
import { PROFILE as FIDD } from "./fidd";
import { PROFILE as GUSD } from "./gusd";
import { PROFILE as MYRC } from "./myrc";
import { PROFILE as PAXG } from "./paxg";
import { PROFILE as PYUSD } from "./pyusd";
import { PROFILE as RLUSD } from "./rlusd";
import { PROFILE as SBC } from "./sbc";
import { PROFILE as USAT } from "./usat";
import { PROFILE as USDA } from "./usda";
import { PROFILE as USDG } from "./usdg";
import { PROFILE as USDGO } from "./usdgo";
import { PROFILE as USDP } from "./usdp";
import { PROFILE as USDPT } from "./usdpt";
import { PROFILE as XSGD } from "./xsgd";
import { PROFILE as XUSD } from "./xusd";

export const COMPILER_PROFILES = {
  AUDD, AUDM, AUDX, AUSD, BRLA, BRLV, CADD, EUROP, FDUSD, FIDD, GUSD, MYRC,
  PAXG, PYUSD, RLUSD, SBC, USAT, USDA, USDG, USDGO, USDP, USDPT, XSGD, XUSD,
} satisfies Partial<Record<IndependentAssuranceProduct, CompilerProfile>>;
