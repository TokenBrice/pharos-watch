import { DIGEST_ENTRIES, isStaticDigestEdition } from "@/lib/digest-registry";

export const dynamic = "force-static";

export function GET() {
  return Response.json(DIGEST_ENTRIES.map(({ date }) => date).filter((date) => !isStaticDigestEdition(date)));
}
