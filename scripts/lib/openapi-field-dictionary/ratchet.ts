/**
 * Monotonic CI ratchet ceiling for undescribed properties across `components.schemas`
 * in `public/openapi.json`. Lower this value as dictionary coverage increases until it
 * reaches `0`; never raise it without an explicit ADR/review decision.
 *
 * Baseline before B3b: 5,534 undescribed properties (0.32% described).
 * Current floor: 0 (100% described across all 65 component schemas and SharedComponents.$defs).
 */
export const MAX_UNDESCRIBED_OPENAPI_PROPERTIES = 0;
