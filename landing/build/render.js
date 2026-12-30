import { readFileSync, readdirSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import Handlebars from "handlebars";
import { renderFooter, renderScrollToTop } from "@simt-dev/web-ui";
import { preferenceBootstrap } from "@simt-dev/web-ui/bootstrap";
import { absoluteUrl, defaultLocale, localePath, locales, site } from "../site.config.js";
import * as content from "../src/content.js";
import { formatHtml, formatText, loadCatalog, lookup } from "./i18n.js";
import { structuredData } from "./structured-data.js";

export const templatesDir = fileURLToPath(new URL("../src/templates/", import.meta.url));
const iconsDir = fileURLToPath(new URL("../node_modules/lucide-static/icons/", import.meta.url));
const iconCache = new Map();
const preferenceScript = preferenceBootstrap({
  themeKey: "simt-dev:theme",
  motionKey: "simt-dev:motion",
});

function iconBody(name) {
  if (!iconCache.has(name)) {
    const svg = readFileSync(`${iconsDir}${name}.svg`, "utf8");
    const body = svg.slice(svg.indexOf(">", svg.indexOf("<svg")) + 1, svg.lastIndexOf("</svg>"));
    iconCache.set(name, body.replace(/\s*\n\s*/g, ""));
  }
  return iconCache.get(name);
}

/** Lucide icon as decorative inline SVG; `x`/`y`/`size` place it inside another SVG. */
function icon(name, { hash }) {
  const { x, y, size = 24 } = hash;
  const className = ["icon", hash.class].filter(Boolean).join(" ");
  const position = x === undefined ? "" : ` x="${x}" y="${y}"`;
  return new Handlebars.SafeString(
    `<svg class="${className}"${position} width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${iconBody(name)}</svg>`,
  );
}

function registerPartials(hbs) {
  const dir = `${templatesDir}partials/`;
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".hbs"))) {
    hbs.registerPartial(basename(file, ".hbs"), readFileSync(dir + file, "utf8"));
  }
}

const keyOf = (args) => args.slice(0, -1).join(".");

function registerHelpers(hbs, catalog) {
  const message = (...args) => lookup(catalog, keyOf(args));
  hbs.registerHelper({
    t: (...args) => new hbs.SafeString(formatHtml(message(...args))),
    text: (...args) => formatText(message(...args)),
    list: (...args) => message(...args),
    fmt: (value) => new hbs.SafeString(formatHtml(value)),
    icon,
    json: (value) => new hbs.SafeString(JSON.stringify(value).replaceAll("<", "\\u003c")),
    preferenceBootstrap: () => new hbs.SafeString(preferenceScript),
    eq: (a, b) => a === b,
    concat: (...args) => args.slice(0, -1).join(""),
    step: (index) => String(index + 1).padStart(2, "0"),
  });
}

function clientMessages(catalog) {
  const pick = (key) => formatText(lookup(catalog, key));
  return {
    themeToLight: pick("a11y.themeToLight"),
    themeToDark: pick("a11y.themeToDark"),
    motionPause: pick("a11y.motionPause"),
    motionPlay: pick("a11y.motionPlay"),
    copied: pick("a11y.copied"),
    copyCommand: pick("a11y.copyCommand"),
  };
}

function handlebarsFor(catalog) {
  const hbs = Handlebars.create();
  registerPartials(hbs);
  registerHelpers(hbs, catalog);
  return hbs;
}

function footerHtml(hbs, catalog, view) {
  const text = (key) => formatText(lookup(catalog, key));
  const brand = hbs.compile(readFileSync(`${templatesDir}partials/brand.hbs`, "utf8"), {
    strict: true,
  })(view);
  const { links, locale, site: siteInfo } = view;
  return renderFooter({
    brand,
    tagline: text("footer.tagline"),
    navLabel: text("a11y.footerNav"),
    groups: [
      {
        title: text("footer.product"),
        links: [
          { href: "#install", label: text("footer.install") },
          { href: "#brief", label: text("nav.brief") },
          { href: "#gates", label: text("nav.gates") },
          { href: "#faq", label: text("nav.faq") },
        ],
      },
      {
        title: text("footer.resources"),
        links: [
          { href: links.github, label: text("footer.github") },
          { href: links.architecture, label: text("footer.architecture") },
          { href: links.commands, label: text("footer.commands") },
          { href: links.ecosystems, label: text("footer.ecosystems") },
        ],
      },
      {
        title: text("footer.universe"),
        links: [
          { href: links.simt, label: text("footer.simt") },
          { href: links.social, label: text("footer.social") },
          { href: links.echo, label: "SIMT ECHO" },
          { href: links.design, label: text("footer.design") },
        ],
      },
    ],
    copyright: text("footer.rights"),
    company: { href: siteInfo.space.url, label: siteInfo.space.name },
    credit: {
      text: text("footer.credit"),
      author: { href: siteInfo.author.url, label: text("footer.author"), rel: "author" },
    },
    notes: [text("footer.privacyNote")],
    englishHref: locale.code === defaultLocale.code ? undefined : localePath(defaultLocale),
  });
}

export function renderPage(code) {
  const locale = locales.find((entry) => entry.code === code);
  if (!locale) {
    throw new Error(`Unknown locale "${code}"`);
  }
  const catalog = loadCatalog(code);
  const hbs = handlebarsFor(catalog);

  const canonical = absoluteUrl(localePath(locale));
  const alternates = locales.map((entry) => ({
    code: entry.code,
    hreflang: entry.hreflang,
    ogLocale: entry.ogLocale,
    path: localePath(entry),
    href: absoluteUrl(localePath(entry)),
    name: loadCatalog(entry.code).meta.languageName,
    current: entry.code === code,
  }));

  const template = hbs.compile(readFileSync(`${templatesDir}page.hbs`, "utf8"), { strict: true });
  const view = {
    locale,
    site,
    links: site.links,
    homePath: localePath(locale),
    canonical,
    xDefault: absoluteUrl("/"),
    ogImage: absoluteUrl("/og-image.png"),
    logoUrl: absoluteUrl(site.logo),
    ogType: "website",
    alternates,
    otherLocales: alternates.filter((entry) => !entry.current),
    content,
    jsonLd: structuredData({ catalog, locale, canonical }),
    clientMessages: clientMessages(catalog),
  };
  view.footer = footerHtml(hbs, catalog, view);
  view.scrollToTop = renderScrollToTop({ label: formatText(lookup(catalog, "a11y.scrollToTop")) });
  return template(view);
}
