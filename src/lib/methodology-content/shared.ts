export type MethodologySectionContent = {
  id: string;
  title: string;
  markdown: string;
  markdownParagraphs: readonly string[];
  historyLinks: readonly { label: string; href: string }[];
};

export function defineMethodologySectionContent({
  id,
  title,
  markdownParagraphs,
  historyLinks = [],
}: {
  id: string;
  title: string;
  markdownParagraphs: readonly string[];
  historyLinks?: readonly { label: string; href: string }[];
}): MethodologySectionContent {
  return {
    id,
    title,
    markdownParagraphs,
    historyLinks,
    markdown: [
      `## ${title}`,
      ...markdownParagraphs,
      ...(historyLinks.length ? [historyLinks.map(({ label, href }) => `[${label}](https://pharos.watch${href})`).join(" · ")] : []),
    ].join("\n\n") + "\n",
  };
}
