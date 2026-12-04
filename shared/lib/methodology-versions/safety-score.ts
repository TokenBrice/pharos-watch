import currentSafetyScoreVersion from "./current-version.json";

// Split from constants.ts so the V9 compute closure does not import every methodology version.
export const SAFETY_SCORE_METHODOLOGY_VERSION = currentSafetyScoreVersion.currentVersion;
export const SAFETY_SCORE_METHODOLOGY_VERSION_LABEL = `v${SAFETY_SCORE_METHODOLOGY_VERSION}`;
export const SAFETY_SCORE_METHODOLOGY_CHANGELOG_PATH = "/methodology/scoring-changelog/";
