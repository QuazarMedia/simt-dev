import { readFileSync } from "node:fs";

/**
 * Single source of truth for site facts shared by templates, SEO files and tests.
 * Adding a locale = add an entry here and a matching `locales/<code>.json` catalog.
 */

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const links = {
  github: "https://github.com/QuazarMedia/simt-dev",
  docs: "https://github.com/QuazarMedia/simt-dev#readme",
  architecture: "https://github.com/QuazarMedia/simt-dev/blob/main/docs/architecture/overview.md",
  commands: "https://github.com/QuazarMedia/simt-dev/blob/main/docs/commands/README.md",
  ecosystems: "https://github.com/QuazarMedia/simt-dev/blob/main/docs/reference/ecosystems.md",
  support: "https://github.com/QuazarMedia/simt-dev/blob/main/docs/reference/support.md",
  changelog: "https://github.com/QuazarMedia/simt-dev/blob/main/CHANGELOG.md",
  gettingStarted: "https://github.com/QuazarMedia/simt-dev/blob/main/docs/getting-started.md",
  agentPlaybook: "https://github.com/QuazarMedia/simt-dev/blob/main/docs/guides/agent-playbook.md",
  releases: "https://github.com/QuazarMedia/simt-dev/releases",
  npm: "https://www.npmjs.com/package/simt-dev",
  pypi: "https://pypi.org/project/simt-dev/",
  simt: "https://simt.space/",
  social: "https://www.simt.social/",
  echo: "https://echo.simt.app/",
  design: "https://design.simt.app/",
};

export const site = {
  url: process.env.SITE_URL ?? "https://dev.simt.app",
  name: "simt-dev",
  displayName: "SIMT dev",
  version: pkg.version,
  published: "2026-11-30",
  logo: "/logo-512.png",
  logoSvg: "/logo.svg",
  themeColor: { dark: "#0f1021", light: "#faf8f4" },
  publisher: "Quazar Media",
  /**
   * SimtX is the publishing organization across SIMT surfaces; Quazar Media is the parent studio.
   * Both levels appear in humans.txt and JSON-LD so structured metadata stays consistent.
   */
  organization: {
    name: "SimtX",
    url: "https://simtx.saidelimam.com",
    sameAs: ["https://github.com/QuazarMedia", "https://simtx.saidelimam.com"],
  },
  space: { name: "SimtX", url: "https://simtx.saidelimam.com" },
  author: { name: "Said Elimam", url: "https://saidelimam.com", email: "said@saidelimam.com" },
  /**
   * ISO 8601 date of the last landing copy change, published as `<lastmod>` in sitemap.xml.
   * Kept as an explicit constant rather than the build date so crawlers see real content updates.
   */
  lastModified: "2026-11-30",
  links,
  sameAs: [links.github, links.npm, links.pypi, links.releases],
};

/** First entry is the default locale and is served from `/`. */
export const locales = [
  { code: "en", hreflang: "en", dir: "ltr", ogLocale: "en_GB" },
  { code: "fr", hreflang: "fr", dir: "ltr", ogLocale: "fr_FR" },
  { code: "es", hreflang: "es", dir: "ltr", ogLocale: "es_ES" },
  { code: "de", hreflang: "de", dir: "ltr", ogLocale: "de_DE" },
  { code: "pt", hreflang: "pt", dir: "ltr", ogLocale: "pt_BR" },
  { code: "ru", hreflang: "ru", dir: "ltr", ogLocale: "ru_RU" },
  { code: "ar", hreflang: "ar", dir: "rtl", ogLocale: "ar_AR" },
];

export const defaultLocale = locales[0];

/** Public path of a locale's page, e.g. `/` or `/ar/`. */
export function localePath(locale) {
  return locale.code === defaultLocale.code ? "/" : `/${locale.code}/`;
}

/** Project-relative HTML entry for a locale, e.g. `index.html` or `ar/index.html`. */
export function localeEntry(locale) {
  return `${localePath(locale).slice(1)}index.html`;
}

export function absoluteUrl(path) {
  return new URL(path, site.url).href;
}
