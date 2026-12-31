# Nive brand assets

Quincena is the Nive symbol. The isotype is the standalone N on a transparent
72 × 72 canvas. The logotype combines the N with the Nive lettering on a
247 × 85 canvas. Use the supplied dark variants on dark surfaces. The favicon,
home-screen icon and manifest icons use the approved tiled artwork.

Astro imports the web artwork from this directory. Angular copies it to both
localized outputs. The gateway serves the account build's English brand files
at `/static/brand/` for shared shell and handoff images. The site and the three
Angular surfaces share the manifest metadata and icons in `site.webmanifest`.

The shared loader uses the animated Quincena SVG as an alpha mask and switches
to the still SVG for reduced-motion preferences. The surface supplies its
existing color.

`public.json` allowlists versioned email and BIMI artwork under `/static/brand/`.
The current email PNG uses the Quincena logotype in green on a transparent
canvas. The current BIMI artwork has a forest background and is an unsigned
candidate. Previously published versions keep their original URLs and bytes.

The locally served fonts are Manrope and JetBrains Mono. Their SIL Open Font
License notices are in [licenses](../../licenses).
