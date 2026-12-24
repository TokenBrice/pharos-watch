export function getRobotsDirectives(robotsTags) {
  return new Set(
    robotsTags.flatMap((robots) =>
      robots
        .toLowerCase()
        .split(/[,\s]+/)
        .map((directive) => directive.trim())
        .filter(Boolean),
    ),
  );
}

export function isIndexable(robotsTags) {
  const directives = getRobotsDirectives(robotsTags);
  return !directives.has("noindex") && !directives.has("none");
}

export function getRobotsConflicts(robotsTags) {
  const directives = getRobotsDirectives(robotsTags);
  const conflicts = [];
  if (directives.has("noindex") && directives.has("index")) {
    conflicts.push("noindex conflicts with index");
  }
  if (directives.has("nofollow") && directives.has("follow")) {
    conflicts.push("nofollow conflicts with follow");
  }
  return conflicts;
}
