/**
 * Compatibility shim retained solely for `src/app/admin/sections/history-section.tsx`
 * (sibling PR6-C4 scope). All other callers import directly from `@/lib/status/*`.
 */
export { formatTimestampSeconds, formatTransitionLabel } from "@/lib/status/dashboard-presentation";
