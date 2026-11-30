import { linePattern, type CompilerProfile } from "./shared";

export const PROFILE: CompilerProfile = {
  product: "RLUSD",
  profile: "rlusd-v1",
  officialIndexUrl: "https://ripple.com/products/stablecoin/transparency/",
  reportUrl: "https://cdn.sanity.io/files/ior4a5y3/production/cde668014d46ea16250f8eda81d4785b87f31105.pdf/RLUSD_Attestation_Report_-_October_2026%20Final.pdf",
  reportDate: "2026-10-30",
  reportAsOf: "2026-10-30T21:00:00Z",
  reportTimeZone: "America/New_York (5:00pm Eastern Time; EDT, UTC-04:00)",
  reportIssuedAt: "2026-11-23T00:00:00Z",
  attestor: "Deloitte & Touche LLP",
  engagement: "AICPA attestation standards examination providing reasonable assurance over management’s RLUSD Reserve Report assertion, including reserve market value by asset class and outstanding stablecoin units",
  conclusion: "unmodified",
  unit: "USD",
  // Page six's asset table and page three's Deloitte signature are images.
  reviewedImageExtraction: {
    reportSha256: "68f1d59b65a2c3d93e6bcf8c1c5c3731451d3854d25588f09384be7bd6d9fcc3",
    reportByteLength: 662780,
    normalizedTextSha256: "0b58c2d0fd33e74785afb29aaaa42cf3a5a2e7aa327dcfa387de97c3bd9aba31",
    pageCount: 6,
    tool: "Poppler pdftotext -layout; rendered pages 3 and 6 checked visually, and the October 30 image column reconciled to the printed text-layer totals",
    text: "Signed by Deloitte & Touche LLP\nReviewed October 30 image column\nU.S. Treasury bills 1,791,207,637\nGovernment money-market funds 379,268,055\nCash and deposit accounts 393,335,074\nImage total Market Value of the Reserve 2,563,810,766",
  },
  assetRows: [
    { code: "treasury-bills", label: "U.S. Treasury bills", pattern: linePattern("U\\.S\\. Treasury bills") },
    { code: "government-mmf", label: "Government money-market funds", pattern: linePattern("Government money-market funds") },
    { code: "cash", label: "Cash and deposit accounts", pattern: linePattern("Cash and deposit accounts") },
  ],
  liabilityRows: [
    { code: "outstanding-rlusd", label: "Outstanding RLUSD across NYDFS-approved XRPL, Ethereum, Base, Unichain, Optimism, Ink, Robinhood and XRPL EVM Sidechain networks", pattern: /^\s*Outstanding Stablecoin Units\s+[0-9,]+\s+([0-9,]+)\s*$/m },
  ],
  requiredText: [
    { label: "RLUSD October report", pattern: /RLUSD Reserve Report\s+October 2026/ },
    { label: "Standard Custody issuer", pattern: /Standard Custody & Trust Company, LLC/ },
    { label: "examined instants", pattern: /October 13, 2026, and October 30,\s+2026, at 5:00pm Eastern Time/ },
    { label: "examined column order", pattern: /October 13, 2026\s+October 30, 2026/ },
    { label: "AICPA examination", pattern: /attestation standards established by the American\s+Institute of Certified Public Accountants \(AICPA\)/ },
    { label: "favorable conclusion", pattern: /In our opinion,[\s\S]*?fairly stated, in all material respects/ },
    { label: "complete approved network scope", pattern: /NYDFS-approved blockchain networks include XRPL, Ethereum, Base, Unichain, Optimism, Ink, Robinhood and the XRPL\s+EVM Sidechain/ },
    { label: "Deloitte signature", pattern: /Signed by Deloitte & Touche LLP/ },
    { label: "signature date", pattern: /November 23, 2026/ },
  ],
  rejectedText: [{ label: "qualified/adverse/disclaimed opinion", pattern: /qualified opinion|adverse opinion|disclaimer of opinion|except for/i }],
  reportedTotals: [
    { label: "outstanding RLUSD", expected: "2431297558", pattern: /^\s*Outstanding Stablecoin Units\s+[0-9,]+\s+([0-9,]+)\s*$/m },
    { label: "market value of reserve", expected: "2563810766", pattern: /^\s*Market value of the Reserves\s+\$\s*[0-9,]+\s+\$\s*([0-9,]+)\s*$/m },
    { label: "image reserve total", expected: "2563810766", pattern: linePattern("Image total Market Value of the Reserve") },
  ],
  reportedAssetTotal: "2563810766",
  computedAssetTotal: "2563810766",
  reportedLiabilityTotal: "2431297558",
};
