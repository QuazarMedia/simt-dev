import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = resolve(rootDir, "public");
const faviconsDir = resolve(publicDir, "favicons");

mkdirSync(faviconsDir, { recursive: true });

const PALETTE = {
  inkVoid: "#0f1021",
  inkSurface: "#161830",
  inkTerminal: "#0b0c1a",
  textPrimary: "#f8f6f2",
  textMuted: "#b9b6d4",
  textFaint: "#8e8ab0",
  ember: "#ff8c42",
  emberGlow: "#ffc766",
  coral: "#ff6f61",
  lilac: "#c9a0ff",
  mint: "#6ae8b7",
  rose: "#ff7e8a",
  cyan: "#38d9ff",
};

const LOGO_CORE_SVG = `
  <polygon points="32,15.5 46.29,23.75 46.29,40.25 32,48.5 17.71,40.25 17.71,23.75" fill="#181734" fill-opacity="0.88" stroke="rgba(255,248,242,0.12)" stroke-width="1" />
  <g fill="none" stroke-width="3.6" stroke-linecap="round">
    <line x1="34.5" y1="11.4" x2="48.6" y2="19.6" stroke="${PALETTE.ember}" />
    <line x1="51.05" y1="23.8" x2="51.05" y2="40.2" stroke="${PALETTE.rose}" />
    <line x1="48.6" y1="44.4" x2="34.5" y2="52.6" stroke="${PALETTE.lilac}" />
    <line x1="29.5" y1="52.6" x2="15.4" y2="44.4" stroke="${PALETTE.mint}" />
    <line x1="12.95" y1="40.2" x2="12.95" y2="23.8" stroke="${PALETTE.cyan}" />
    <line x1="15.4" y1="19.6" x2="29.5" y2="11.4" stroke="${PALETTE.emberGlow}" />
  </g>
  <path d="M21.5 24.5 L30.2 32 L21.5 39.5" fill="none" stroke="#FFF8F2" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" />
  <path d="M33.5 39.5 H42.5" fill="none" stroke="${PALETTE.mint}" stroke-width="3.3" stroke-linecap="round" />
  <circle cx="38.5" cy="27.5" r="5.8" fill="none" stroke="${PALETTE.emberGlow}" stroke-opacity="0.42" stroke-width="1.2" />
  <circle cx="38.5" cy="27.5" r="3.2" fill="${PALETTE.ember}" />
  <circle cx="38.5" cy="27.5" r="1.4" fill="#FFE4A8" />
`;

function brandTileSvg({ size, rounded = true, border = true, emblemScale = 1 }) {
  const rx = rounded ? 14.5 : 0;
  const tileRect = border
    ? `<rect x="0.75" y="0.75" width="62.5" height="62.5" rx="${rx}" fill="url(#tile-glow)" stroke="rgba(225,215,255,0.18)" stroke-width="1.5" />`
    : `<rect x="0" y="0" width="64" height="64" rx="${rx}" fill="url(#tile-glow)" />`;

  const offset = 32 * (1 - emblemScale);
  const coreTransform =
    emblemScale === 1
      ? LOGO_CORE_SVG
      : `<g transform="translate(${offset.toFixed(3)} ${offset.toFixed(3)}) scale(${emblemScale})">${LOGO_CORE_SVG}</g>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64">
  <defs>
    <radialGradient id="tile-glow" cx="50%" cy="38%" r="68%">
      <stop offset="0%" stop-color="#251c45" />
      <stop offset="58%" stop-color="#141329" />
      <stop offset="100%" stop-color="#0d0e1e" />
    </radialGradient>
  </defs>
  ${tileRect}
  ${coreTransform}
</svg>`;
}

function ogImageSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <pattern id="og-grid" width="40" height="40" patternUnits="userSpaceOnUse">
      <path d="M40 0H0V40" fill="none" stroke="rgba(235,232,255,0.048)" stroke-width="1" />
    </pattern>

    <radialGradient id="nebula-ember" cx="22%" cy="28%" r="55%">
      <stop offset="0%" stop-color="${PALETTE.ember}" stop-opacity="0.18" />
      <stop offset="65%" stop-color="${PALETTE.ember}" stop-opacity="0.03" />
      <stop offset="100%" stop-color="${PALETTE.inkVoid}" stop-opacity="0" />
    </radialGradient>

    <radialGradient id="nebula-lilac" cx="76%" cy="50%" r="52%">
      <stop offset="0%" stop-color="${PALETTE.lilac}" stop-opacity="0.22" />
      <stop offset="50%" stop-color="${PALETTE.mint}" stop-opacity="0.09" />
      <stop offset="100%" stop-color="${PALETTE.inkVoid}" stop-opacity="0" />
    </radialGradient>

    <radialGradient id="prism-core-glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="${PALETTE.ember}" stop-opacity="0.46" />
      <stop offset="46%" stop-color="${PALETTE.lilac}" stop-opacity="0.22" />
      <stop offset="100%" stop-color="${PALETTE.inkVoid}" stop-opacity="0" />
    </radialGradient>

    <radialGradient id="og-logo-tile" cx="50%" cy="38%" r="68%">
      <stop offset="0%" stop-color="#251c45" />
      <stop offset="58%" stop-color="#141329" />
      <stop offset="100%" stop-color="#0d0e1e" />
    </radialGradient>

    <linearGradient id="accent-text-grad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="${PALETTE.emberGlow}" />
      <stop offset="55%" stop-color="${PALETTE.ember}" />
      <stop offset="100%" stop-color="${PALETTE.rose}" />
    </linearGradient>

    <linearGradient id="facet-top" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${PALETTE.emberGlow}" stop-opacity="0.44" />
      <stop offset="100%" stop-color="${PALETTE.ember}" stop-opacity="0.12" />
    </linearGradient>

    <linearGradient id="facet-left" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${PALETTE.lilac}" stop-opacity="0.38" />
      <stop offset="100%" stop-color="#221933" stop-opacity="0.62" />
    </linearGradient>

    <linearGradient id="facet-right" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${PALETTE.mint}" stop-opacity="0.32" />
      <stop offset="100%" stop-color="#15192b" stop-opacity="0.66" />
    </linearGradient>

    <linearGradient id="facet-core" x1="18%" y1="0%" x2="82%" y2="100%">
      <stop offset="0%" stop-color="#fff8f2" stop-opacity="0.2" />
      <stop offset="50%" stop-color="${PALETTE.lilac}" stop-opacity="0.18" />
      <stop offset="100%" stop-color="${PALETTE.ember}" stop-opacity="0.26" />
    </linearGradient>

    <linearGradient id="beam-coral" x1="0%" y1="50%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="${PALETTE.ember}" stop-opacity="0.95" />
      <stop offset="100%" stop-color="${PALETTE.coral}" stop-opacity="0.85" />
    </linearGradient>

    <linearGradient id="beam-lilac" x1="0%" y1="50%" x2="100%" y2="50%">
      <stop offset="0%" stop-color="${PALETTE.emberGlow}" stop-opacity="0.9" />
      <stop offset="100%" stop-color="${PALETTE.lilac}" stop-opacity="0.9" />
    </linearGradient>

    <linearGradient id="beam-mint" x1="0%" y1="50%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${PALETTE.lilac}" stop-opacity="0.85" />
      <stop offset="100%" stop-color="${PALETTE.mint}" stop-opacity="0.9" />
    </linearGradient>

    <linearGradient id="card-bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#1c1f3d" stop-opacity="0.92" />
      <stop offset="100%" stop-color="#121428" stop-opacity="0.94" />
    </linearGradient>
  </defs>

  <!-- Midnight-ink canvas & atmospheric nebula -->
  <rect width="1200" height="630" fill="${PALETTE.inkVoid}" />
  <rect width="1200" height="630" fill="url(#og-grid)" />
  <rect width="1200" height="630" fill="url(#nebula-ember)" />
  <rect width="1200" height="630" fill="url(#nebula-lilac)" />

  <!-- Subtle starfield -->
  <g fill="rgba(248,246,255,0.45)">
    <circle cx="96" cy="54" r="1.4" />
    <circle cx="242" cy="88" r="1.1" />
    <circle cx="480" cy="64" r="1.5" />
    <circle cx="628" cy="112" r="1.2" />
    <circle cx="1116" cy="78" r="1.4" />
    <circle cx="1148" cy="546" r="1.3" />
    <circle cx="574" cy="560" r="1.2" />
    <circle cx="132" cy="576" r="1.1" />
  </g>

  <!-- Outer hairline border -->
  <rect x="20" y="20" width="1160" height="590" rx="24" fill="none" stroke="rgba(242,238,255,0.12)" stroke-width="1.5" />

  <!-- Right-side optical prism diagram centered around (840, 315) -->
  <g>
    <!-- Orbital rings & axes -->
    <g stroke="rgba(235,232,255,0.08)" stroke-width="1" fill="none">
      <line x1="840" y1="54" x2="840" y2="576" />
      <line x1="590" y1="315" x2="1156" y2="315" />
      <circle cx="840" cy="315" r="126" stroke-dasharray="4 6" />
      <circle cx="840" cy="315" r="196" />
      <circle cx="840" cy="315" r="264" stroke="rgba(201,160,255,0.1)" />
    </g>

    <!-- Core glow -->
    <circle cx="840" cy="315" r="175" fill="url(#prism-core-glow)" />

    <!-- Input ribbons converging into the crystal -->
    <g fill="none" stroke-width="2.5" stroke-linecap="round" opacity="0.88">
      <path d="M636 168 C692 168 712 246 756 266" stroke="${PALETTE.ember}" />
      <path d="M622 264 C684 264 704 294 744 300" stroke="${PALETTE.lilac}" />
      <path d="M622 366 C684 366 704 336 744 330" stroke="${PALETTE.mint}" />
      <path d="M636 462 C692 462 712 384 756 364" stroke="${PALETTE.rose}" />
    </g>

    <!-- Input node chips -->
    <g font-family="'Space Grotesk', 'Inter', -apple-system, BlinkMacSystemFont, sans-serif" font-size="13" font-weight="600" letter-spacing="0.02em">
      <g transform="translate(540 151)">
        <rect width="98" height="34" rx="17" fill="#181a34" stroke="rgba(255,140,66,0.45)" stroke-width="1.2" />
        <circle cx="17" cy="17" r="4" fill="${PALETTE.ember}" />
        <text x="30" y="21.5" fill="${PALETTE.textPrimary}">Rules</text>
      </g>
      <g transform="translate(526 247)">
        <rect width="98" height="34" rx="17" fill="#181a34" stroke="rgba(201,160,255,0.45)" stroke-width="1.2" />
        <circle cx="17" cy="17" r="4" fill="${PALETTE.lilac}" />
        <text x="30" y="21.5" fill="${PALETTE.textPrimary}">Skills</text>
      </g>
      <g transform="translate(520 349)">
        <rect width="110" height="34" rx="17" fill="#181a34" stroke="rgba(106,232,183,0.45)" stroke-width="1.2" />
        <circle cx="17" cy="17" r="4" fill="${PALETTE.mint}" />
        <text x="30" y="21.5" fill="${PALETTE.textPrimary}">Decisions</text>
      </g>
      <g transform="translate(534 445)">
        <rect width="104" height="34" rx="17" fill="#181a34" stroke="rgba(255,123,137,0.45)" stroke-width="1.2" />
        <circle cx="17" cy="17" r="4" fill="${PALETTE.rose}" />
        <text x="30" y="21.5" fill="${PALETTE.textPrimary}">Graph</text>
      </g>
    </g>

    <!-- Spectral output beams fanning from prism to CLI, MCP, Hooks -->
    <g fill="none" stroke-linecap="round">
      <path d="M926 270 C962 252 974 176 1004 172" stroke="url(#beam-coral)" stroke-width="4" opacity="0.95" />
      <path d="M926 270 C962 252 974 176 1004 172" stroke="#ffd4b8" stroke-width="1.2" opacity="0.7" />

      <path d="M936 315 L1004 315" stroke="url(#beam-lilac)" stroke-width="4" opacity="0.95" />
      <path d="M936 315 L1004 315" stroke="#efe2ff" stroke-width="1.2" opacity="0.7" />

      <path d="M926 360 C962 378 974 454 1004 458" stroke="url(#beam-mint)" stroke-width="4" opacity="0.95" />
      <path d="M926 360 C962 378 974 454 1004 458" stroke="#d9fff0" stroke-width="1.2" opacity="0.7" />
    </g>

    <!-- Faceted crystal prism centered at (840, 315) -->
    <g>
      <polygon points="840,196 840,254 744,256" fill="url(#facet-top)" stroke="rgba(255,199,102,0.42)" stroke-width="1.2" />
      <polygon points="840,196 936,256 840,254" fill="url(#facet-top)" stroke="rgba(255,199,102,0.42)" stroke-width="1.2" />
      <polygon points="744,256 786,282 786,348 744,374" fill="url(#facet-left)" stroke="rgba(201,160,255,0.38)" stroke-width="1.2" />
      <polygon points="936,256 894,282 894,348 936,374" fill="url(#facet-right)" stroke="rgba(106,232,183,0.38)" stroke-width="1.2" />
      <polygon points="744,374 840,376 840,434" fill="url(#facet-left)" stroke="rgba(201,160,255,0.35)" stroke-width="1.2" />
      <polygon points="936,374 840,434 840,376" fill="url(#facet-right)" stroke="rgba(106,232,183,0.35)" stroke-width="1.2" />
      <polygon points="840,254 894,282 894,348 840,376 786,348 786,282" fill="url(#facet-core)" stroke="rgba(248,246,255,0.28)" stroke-width="1.2" />
      <polygon points="840,196 936,256 936,374 840,434 744,374 744,256" fill="none" stroke="rgba(242,238,255,0.42)" stroke-width="1.8" />

      <!-- 3x3 crystal lattice -->
      <g stroke="rgba(242,238,255,0.28)" stroke-width="1.2">
        <line x1="814" y1="289" x2="866" y2="289" />
        <line x1="814" y1="315" x2="866" y2="315" />
        <line x1="814" y1="341" x2="866" y2="341" />
        <line x1="814" y1="289" x2="814" y2="341" />
        <line x1="840" y1="289" x2="840" y2="341" />
        <line x1="866" y1="289" x2="866" y2="341" />
      </g>
      <g fill="${PALETTE.lilac}">
        <circle cx="814" cy="289" r="3" />
        <circle cx="840" cy="289" r="3" />
        <circle cx="866" cy="289" r="3" />
        <circle cx="814" cy="315" r="3" />
        <circle cx="866" cy="315" r="3" />
        <circle cx="814" cy="341" r="3" />
        <circle cx="840" cy="341" r="3" />
        <circle cx="866" cy="341" r="3" />
      </g>
      <circle cx="840" cy="315" r="6" fill="${PALETTE.ember}" />
      <circle cx="840" cy="315" r="11" fill="none" stroke="${PALETTE.emberGlow}" stroke-opacity="0.55" stroke-width="1.4" />
    </g>

    <!-- Output portals: CLI, MCP, Hooks -->
    <g>
      <!-- CLI portal -->
      <g transform="translate(1004 134)">
        <rect width="146" height="76" rx="15" fill="url(#card-bg)" stroke="rgba(255,140,66,0.52)" stroke-width="1.5" />
        <rect x="15" y="14" width="28" height="4" rx="2" fill="${PALETTE.ember}" />
        <circle cx="126" cy="22" r="4.5" fill="${PALETTE.ember}" />
        <text x="15" y="42" fill="${PALETTE.textPrimary}" font-family="'Space Grotesk', 'Inter', -apple-system, sans-serif" font-size="18" font-weight="700">CLI</text>
        <text x="15" y="61" fill="${PALETTE.textMuted}" font-family="'JetBrains Mono', 'SF Mono', Menlo, monospace" font-size="11.5">simt brief · gate</text>
      </g>

      <!-- MCP portal -->
      <g transform="translate(1004 277)">
        <rect width="146" height="76" rx="15" fill="url(#card-bg)" stroke="rgba(201,160,255,0.52)" stroke-width="1.5" />
        <rect x="15" y="14" width="28" height="4" rx="2" fill="${PALETTE.lilac}" />
        <circle cx="126" cy="22" r="4.5" fill="${PALETTE.lilac}" />
        <text x="15" y="42" fill="${PALETTE.textPrimary}" font-family="'Space Grotesk', 'Inter', -apple-system, sans-serif" font-size="18" font-weight="700">MCP</text>
        <text x="15" y="61" fill="${PALETTE.textMuted}" font-family="'JetBrains Mono', 'SF Mono', Menlo, monospace" font-size="11.5">read-only stdio</text>
      </g>

      <!-- Hooks portal -->
      <g transform="translate(1004 420)">
        <rect width="146" height="76" rx="15" fill="url(#card-bg)" stroke="rgba(106,232,183,0.52)" stroke-width="1.5" />
        <rect x="15" y="14" width="28" height="4" rx="2" fill="${PALETTE.mint}" />
        <circle cx="126" cy="22" r="4.5" fill="${PALETTE.mint}" />
        <text x="15" y="42" fill="${PALETTE.textPrimary}" font-family="'Space Grotesk', 'Inter', -apple-system, sans-serif" font-size="18" font-weight="700">Hooks</text>
        <text x="15" y="61" fill="${PALETTE.textMuted}" font-family="'JetBrains Mono', 'SF Mono', Menlo, monospace" font-size="11.5">agent · git gates</text>
      </g>
    </g>
  </g>

  <!-- Left column: brand identity, wordmark, tagline & install command -->
  <g transform="translate(68 74)">
    <!-- Eyebrow pill -->
    <rect width="346" height="32" rx="16" fill="rgba(255,140,66,0.1)" stroke="rgba(255,140,66,0.34)" stroke-width="1.2" />
    <circle cx="18" cy="16" r="4" fill="${PALETTE.ember}" />
    <text x="32" y="20.5" fill="${PALETTE.emberGlow}" font-family="'Space Grotesk', 'Inter', -apple-system, sans-serif" font-size="12" font-weight="700" letter-spacing="0.1em">OPEN-SOURCE · LOCAL-FIRST · APACHE-2.0</text>

    <!-- simt-dev spectral prism mark + display wordmark -->
    <g transform="translate(0 68)">
      <g transform="translate(0 -4) scale(0.9375)">
        <rect x="0.75" y="0.75" width="62.5" height="62.5" rx="14.5" fill="url(#og-logo-tile)" stroke="rgba(225,215,255,0.22)" stroke-width="1.5" />
        ${LOGO_CORE_SVG}
      </g>
      <text x="76" y="42" font-family="'Space Grotesk', 'Inter', -apple-system, BlinkMacSystemFont, sans-serif" font-size="44" letter-spacing="-0.02em">
        <tspan fill="${PALETTE.textPrimary}" font-weight="700">SIMT</tspan>
        <tspan fill="${PALETTE.ember}" font-weight="500" dx="6">dev</tspan>
      </text>
    </g>

    <!-- Primary tagline -->
    <text x="0" y="216" font-family="'Space Grotesk', 'Inter', -apple-system, BlinkMacSystemFont, sans-serif" font-size="52" font-weight="700" letter-spacing="-0.03em">
      <tspan x="0" dy="0" fill="${PALETTE.textPrimary}">One core.</tspan>
      <tspan x="0" dy="62" fill="url(#accent-text-grad)">Every agent.</tspan>
    </text>

    <!-- Concise value proposition -->
    <text x="0" y="330" fill="${PALETTE.textMuted}" font-family="'Source Sans 3', 'Inter', -apple-system, BlinkMacSystemFont, sans-serif" font-size="21" font-weight="400">
      <tspan x="0" dy="0">Deterministic rules, SQLite FTS5 code graph,</tspan>
      <tspan x="0" dy="30">and verifiable checkpoints with zero dependencies.</tspan>
    </text>

    <!-- Install command pill -->
    <g transform="translate(0 412)">
      <rect width="318" height="48" rx="12" fill="${PALETTE.inkTerminal}" stroke="rgba(242,238,255,0.16)" stroke-width="1.3" />
      <text x="20" y="30" font-family="'JetBrains Mono', 'SF Mono', Menlo, monospace" font-size="18" font-weight="500">
        <tspan fill="${PALETTE.ember}">$</tspan>
        <tspan fill="${PALETTE.textPrimary}" dx="10">npm i -g simt-dev</tspan>
      </text>
    </g>
  </g>
</svg>`;
}

function buildPngInIco(pngBuffer, width = 32, height = 32) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type: 1 = ICO
  header.writeUInt16LE(1, 4); // Image count: 1

  const entry = Buffer.alloc(16);
  entry.writeUInt8(width >= 256 ? 0 : width, 0);
  entry.writeUInt8(height >= 256 ? 0 : height, 1);
  entry.writeUInt8(0, 2); // Palette color count
  entry.writeUInt8(0, 3); // Reserved
  entry.writeUInt16LE(1, 4); // Color planes
  entry.writeUInt16LE(32, 6); // Bits per pixel
  entry.writeUInt32LE(pngBuffer.length, 8); // PNG payload size
  entry.writeUInt32LE(header.length + entry.length, 12); // Offset to image data

  return Buffer.concat([header, entry, pngBuffer]);
}

async function renderPng(svg, outputPath, width, height) {
  const buffer = await sharp(Buffer.from(svg))
    .resize(width, height)
    .png({ compressionLevel: 9 })
    .toBuffer();
  writeFileSync(outputPath, buffer);
  return buffer;
}

async function main() {
  await renderPng(
    brandTileSvg({ size: 512, rounded: true, border: true, emblemScale: 1 }),
    resolve(publicDir, "logo-512.png"),
    512,
    512,
  );

  await renderPng(ogImageSvg(), resolve(publicDir, "og-image.png"), 1200, 630);

  await renderPng(
    brandTileSvg({ size: 64, rounded: true, border: true, emblemScale: 1 }),
    resolve(faviconsDir, "favicon-16x16.png"),
    16,
    16,
  );

  const favicon32 = await renderPng(
    brandTileSvg({ size: 64, rounded: true, border: true, emblemScale: 1 }),
    resolve(faviconsDir, "favicon-32x32.png"),
    32,
    32,
  );

  writeFileSync(resolve(publicDir, "favicon.ico"), buildPngInIco(favicon32, 32, 32));

  await renderPng(
    brandTileSvg({ size: 180, rounded: false, border: false, emblemScale: 1.04 }),
    resolve(faviconsDir, "apple-touch-icon.png"),
    180,
    180,
  );

  await renderPng(
    brandTileSvg({ size: 192, rounded: true, border: true, emblemScale: 1 }),
    resolve(faviconsDir, "android-chrome-192x192.png"),
    192,
    192,
  );

  await renderPng(
    brandTileSvg({ size: 512, rounded: true, border: true, emblemScale: 1 }),
    resolve(faviconsDir, "android-chrome-512x512.png"),
    512,
    512,
  );

  // Maskable icons keep artwork inside the central 80% safe zone.
  await renderPng(
    brandTileSvg({ size: 192, rounded: false, border: false, emblemScale: 0.86 }),
    resolve(faviconsDir, "simt-maskable-192x192.png"),
    192,
    192,
  );

  await renderPng(
    brandTileSvg({ size: 512, rounded: false, border: false, emblemScale: 0.86 }),
    resolve(faviconsDir, "simt-maskable-512x512.png"),
    512,
    512,
  );

  await renderPng(
    brandTileSvg({ size: 150, rounded: false, border: false, emblemScale: 1.02 }),
    resolve(faviconsDir, "msapplication-tile-150x150.png"),
    150,
    150,
  );

  console.log("Generated all landing brand assets in public/ and public/favicons/.");
}

await main();
