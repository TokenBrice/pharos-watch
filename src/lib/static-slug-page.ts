import type { Metadata } from "next";
import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { buildPageMetadata } from "@/lib/page-metadata";

interface SlugPageMetadata {
  title: string;
  description: string;
  href: string;
}

interface StaticSlugRouteConfig<TParamKey extends string, TParamItem, TPage = TParamItem> {
  paramKey: TParamKey;
  pages: ReadonlyArray<TParamItem>;
  /**
   * Optional prebuilt slug lookup map. When neither `getPage` nor `pageBySlug`
   * is supplied, `createStaticSlugRoute` builds a duplicate-checked map from
   * `pages` using `getSlug`.
   */
  pageBySlug?: ReadonlyMap<string, TPage>;
  /**
   * Optional lazy lookup by slug for routes whose full page model is built on
   * demand or backed by an external index. Takes precedence over `pageBySlug`.
   */
  getPage?: (slug: string) => TPage | undefined;
  getSlug?: (page: TParamItem) => string;
  metadata?: (page: TPage, slug: string) => Metadata;
  missingMetadata?: Metadata;
  missingTitle?: string;
  /** Optional fallback render when a slug is unknown; defaults to `notFound()`. */
  renderMissing?: (slug: string) => ReactNode;
  render: (page: TPage, slug: string) => ReactNode;
}

export function createStaticSlugRoute<TParamKey extends string, TParamItem, TPage = TParamItem>({
  paramKey,
  pages,
  pageBySlug,
  getPage,
  getSlug = (page) => (page as { slug: string }).slug,
  metadata,
  missingMetadata,
  missingTitle,
  renderMissing,
  render,
}: StaticSlugRouteConfig<TParamKey, TParamItem, TPage>) {
  let defaultMap: Map<string, TPage> | null = null;
  if (!getPage && !pageBySlug) {
    defaultMap = new Map<string, TPage>();
    for (const page of pages) {
      const slug = getSlug(page);
      if (defaultMap.has(slug)) {
        throw new Error(`Duplicate static slug "${slug}" for route param "${paramKey}"`);
      }
      defaultMap.set(slug, page as unknown as TPage);
    }
  }

  const resolvePage = (slug: string): TPage | undefined => {
    if (getPage) return getPage(slug);
    if (pageBySlug) return pageBySlug.get(slug);
    return defaultMap?.get(slug);
  };

  const fallbackMissingMetadata: Metadata = missingMetadata ?? {
    title: missingTitle ?? "Not Found",
    robots: { index: false },
  };

  return {
    generateStaticParams() {
      return pages.map((page) => ({ [paramKey]: getSlug(page) }) as Record<TParamKey, string>);
    },
    async generateMetadata({ params }: { params: Promise<Record<TParamKey, string>> }): Promise<Metadata> {
      const routeParams = await params;
      const slug = routeParams[paramKey];
      const page = resolvePage(slug);
      if (!page) return fallbackMissingMetadata;
      if (metadata) return metadata(page, slug);

      const slugPage = page as unknown as SlugPageMetadata;
      return buildPageMetadata({
        title: slugPage.title,
        description: slugPage.description,
        canonical: slugPage.href,
      });
    },
    async Page({ params }: { params: Promise<Record<TParamKey, string>> }) {
      const routeParams = await params;
      const slug = routeParams[paramKey];
      const page = resolvePage(slug);
      if (!page) {
        if (renderMissing) return renderMissing(slug);
        notFound();
      }

      return render(page, slug);
    },
  };
}
