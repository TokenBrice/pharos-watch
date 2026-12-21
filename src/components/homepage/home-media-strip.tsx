import Link from "next/link";

import { API_PARTNERS } from "@/lib/api-partners";
import { MEDIA_APPEARANCES } from "@/lib/media-appearances";
import { formatProseList } from "@shared/lib/format";

export function HomeApiStrip() {
  return (
    <HomeCredibilityStrip
      id="home-api-strip-title"
      title="Pharos API"
      label="API used by"
      href="/api/"
      className="min-w-0 lg:shrink-0"
      items={API_PARTNERS.map(({ name, logoSrc }) => ({ key: name, name, logoSrc }))}
    />
  );
}

export function HomeMediaStrip() {
  return (
    <HomeCredibilityStrip
      id="home-media-strip-title"
      title="Pharos in the media"
      label="Seen on"
      href="/about/#media"
      className="min-w-0 lg:flex-1"
      items={MEDIA_APPEARANCES.map(({ href, host, hostLogoSrc }) => ({ key: href, name: host, logoSrc: hostLogoSrc }))}
    />
  );
}

function HomeCredibilityStrip({ id, title, label, href, className, items }: {
  id: string;
  title: string;
  label: string;
  href: string;
  className: string;
  items: readonly { key: string; name: string; logoSrc: string }[];
}) {
  return (
    <section aria-labelledby={id} className={className}>
      <h2 id={id} className="sr-only">
        {title}
      </h2>
      <Link
        href={href}
        prefetch={false}
        className="pharos-card-shell pharos-focus-ring group flex items-center gap-3 px-4 py-3 transition-colors hover:border-frost-blue/40"
      >
        <span className="pharos-label shrink-0">{label}</span>
        <span className="flex shrink-0 -space-x-2">
          {items.map((item) => (
            // Native server markup avoids sharing Next Image's client reference
            // with the root homepage entry in descendant route manifests.
            <img
              key={item.key}
              src={item.logoSrc}
              alt=""
              width={24}
              height={24}
              loading="lazy"
              className="h-6 w-6 rounded-full border border-background bg-background"
            />
          ))}
        </span>
        <span className="truncate text-sm text-muted-foreground transition-colors group-hover:text-foreground">
          {formatProseList(items.map((item) => item.name))}
        </span>
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-hover:translate-x-0.5 group-hover:text-foreground"
        >
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <path d="M8 12h8m-4-4 4 4-4 4" />
        </svg>
      </Link>
    </section>
  );
}
