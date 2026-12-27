# Font Originals

The digest loader uses the Newsreader subsets. The cemetery card uses Geist
Regular and Bold. Geist Mono is a test fixture for social preview builds.
Keep these originals outside the app tree.

Do not delete. Regenerate woff2 with `npm run subset:fonts`.

## Upstream sources

| File | Upstream |
| --- | --- |
| `Geist-Regular.ttf` | https://github.com/vercel/geist-font (SIL Open Font License) |
| `Geist-Bold.ttf` | https://github.com/vercel/geist-font (SIL Open Font License) |
| `GeistMono-Regular.ttf` | https://github.com/vercel/geist-font (SIL Open Font License) |
| `Newsreader-Variable.ttf` | https://github.com/productiontype/Newsreader (SIL Open Font License) |
| `Newsreader-Italic-Variable.ttf` | https://github.com/productiontype/Newsreader (SIL Open Font License) |

The Worker's OG renderer reads only the social-card instances in
`worker/assets/fonts/social-card/` (see `docs/process/font-assets.md`).
