import { BLOG_POSTS } from "@/data/blog";
import sitemapDates from "@/generated/sitemap-dates.json";
import { createRssRoute, toRfc822, type RssItem } from "@/lib/rss";
import { SITE_ORIGIN as SITE_URL } from "@shared/lib/runtime-origins";

export const dynamic = "force-static";
export const revalidate = false;

const FEED_PATH = "/feed/blog.xml";

function blogItems(): RssItem[] {
  return BLOG_POSTS.map((post) => ({
    title: post.title,
    link: `${SITE_URL}/blog/${post.slug}/`,
    description: post.description,
    guid: `pharos:blog:${post.slug}`,
    pubDate: toRfc822(`${post.datePublished}T00:00:00Z`),
  }));
}

function blogFeedLastBuildDate(): string {
  const dates = sitemapDates as Record<string, string>;
  let latestMs = 0;
  for (const post of BLOG_POSTS) {
    const publishedMs = Date.parse(`${post.datePublished}T00:00:00Z`);
    if (Number.isFinite(publishedMs) && publishedMs > latestMs) latestMs = publishedMs;
    const modifiedMs = Date.parse(dates[`/blog/${post.slug}/`] ?? "");
    if (Number.isFinite(modifiedMs) && modifiedMs > latestMs) latestMs = modifiedMs;
  }
  return toRfc822(latestMs > 0 ? new Date(latestMs) : new Date(0));
}

export const GET = createRssRoute({
  title: "Pharos Blog",
  link: `${SITE_URL}/blog/`,
  feedUrl: `${SITE_URL}${FEED_PATH}`,
  description:
    "Product updates and the story of Pharos — what shipped, what's next, and why we build stablecoin risk tooling in the open.",
  lastBuildDate: blogFeedLastBuildDate,
  items: blogItems,
});
