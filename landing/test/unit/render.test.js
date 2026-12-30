import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { formatText, loadCatalog, lookup } from "../../build/i18n.js";
import { renderPage } from "../../build/render.js";
import { absoluteUrl, defaultLocale, localeEntry, localePath, locales, site } from "../../site.config.js";
import { briefScenarios, installChannels, quickstartSteps, surfaceTabs } from "../../src/content.js";

const distDir = fileURLToPath(new URL("../../dist/", import.meta.url));
const placeholderTokens = ["{brand}", "{cli}", "{simt}", "{publisher}", "{year}"];

function stripTagBodies(html) {
  return html.replace(/(<(?:script|style)\b[^>]*>)[\s\S]*?(<\/(?:script|style)>)/gi, "$1$2");
}

function matchTags(html, tagName) {
  return [...html.matchAll(new RegExp(`<${tagName}(?=\\s|>|\\/)[^>]*>`, "gi"))].map((m) => m[0]);
}

function getAttr(tag, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = tag.match(
    new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, "i"),
  );
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? "";
}

function hasBoolAttr(tag, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\s)${escaped}(?=\\s|>|\\/|\\=|$)`, "i").test(tag);
}

function hasClass(tag, className) {
  const value = getAttr(tag, "class");
  return value ? value.split(/\s+/).includes(className) : false;
}

function extractInlineScripts(html) {
  const scripts = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = match[1];
    const body = match[2];
    if (/(?:^|\s)src\s*=/i.test(attrs)) continue;
    const type = getAttr(`<script${attrs}>`, "type");
    if (type && /^application\/(?:ld\+)?json$/i.test(type)) continue;
    scripts.push(body);
  }
  return scripts;
}

function extractJsonLd(html) {
  const matches = [
    ...html.matchAll(
      /<script\b[^>]*\btype=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi,
    ),
  ];
  expect(matches.length).toBe(1);
  return JSON.parse(matches[0][1]);
}

function toDistAssetPath(rawUrl, baseDir = "/") {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("tel:")
  ) {
    return null;
  }

  let pathname;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    const parsed = new URL(trimmed);
    const siteOrigin = new URL(site.url).origin;
    if (parsed.origin !== siteOrigin) return null;
    pathname = parsed.pathname;
  } else if (trimmed.startsWith("/")) {
    pathname = trimmed.split(/[?#]/)[0];
  } else {
    pathname = posix.resolve(baseDir, trimmed.split(/[?#]/)[0]);
  }

  if (pathname.endsWith("/")) return null;
  return pathname.slice(1);
}

function assertDistFile(relPath, context) {
  const fullPath = resolve(distDir, relPath);
  expect(
    fullPath.startsWith(distDir),
    `Expected asset "${relPath}" (${context}) to resolve inside dist/`,
  ).toBe(true);
  expect(existsSync(fullPath), `Missing built asset "${relPath}" referenced in ${context}`).toBe(
    true,
  );
  expect(statSync(fullPath).isFile(), `Expected "${relPath}" (${context}) to be a file`).toBe(true);
}

describe("landing page per-locale rendering", () => {
  describe.each(locales)("$code ($hreflang)", (locale) => {
    const catalog = loadCatalog(locale.code);
    const canonical = absoluteUrl(localePath(locale));
    let html = "";
    let structuralHtml = "";

    beforeAll(() => {
      html = renderPage(locale.code);
      structuralHtml = stripTagBodies(html);
    });

    it("declares lang, dir, and self-referencing canonical URL on https://dev.simt.app", () => {
      const htmlTag = matchTags(structuralHtml, "html")[0];
      expect(htmlTag).toBeDefined();
      expect(getAttr(htmlTag, "lang")).toBe(locale.hreflang);
      expect(getAttr(htmlTag, "dir")).toBe(locale.code === "ar" ? "rtl" : "ltr");
      expect(getAttr(htmlTag, "dir")).toBe(locale.dir);

      const canonicalLinks = matchTags(structuralHtml, "link").filter(
        (tag) => getAttr(tag, "rel") === "canonical",
      );
      expect(canonicalLinks).toHaveLength(1);
      const href = getAttr(canonicalLinks[0], "href");
      expect(href).toBe(canonical);
      expect(href.startsWith("https://dev.simt.app")).toBe(true);
    });

    it("links every locale plus x-default in <link rel='alternate' hreflang=...>", () => {
      const alternateLinks = matchTags(structuralHtml, "link").filter(
        (tag) => getAttr(tag, "rel") === "alternate" && getAttr(tag, "hreflang") !== null,
      );
      const byHreflang = new Map(
        alternateLinks.map((tag) => [getAttr(tag, "hreflang"), getAttr(tag, "href")]),
      );

      for (const entry of locales) {
        expect(byHreflang.get(entry.hreflang)).toBe(absoluteUrl(localePath(entry)));
      }
      expect(byHreflang.get("x-default")).toBe(absoluteUrl("/"));
      expect(alternateLinks).toHaveLength(locales.length + 1);
    });

    it("renders one native locale <select> with hidden label, selected current option, and <noscript> fallback", () => {
      const selects = matchTags(structuralHtml, "select");
      expect(selects).toHaveLength(1);
      expect(getAttr(selects[0], "id")).toBe("locale-switch-select");
      expect(hasBoolAttr(selects[0], "data-locale-select")).toBe(true);

      const labelMatch = structuralHtml.match(
        /<label\b[^>]*for=["']?locale-switch-select["']?[^>]*>[\s\S]*?<\/label>/i,
      );
      expect(labelMatch).not.toBeNull();
      expect(hasClass(labelMatch[0], "visually-hidden")).toBe(true);

      const selectBlock = structuralHtml.match(
        /<select\b[^>]*id=["']?locale-switch-select["']?[^>]*>([\s\S]*?)<\/select>/i,
      );
      expect(selectBlock).not.toBeNull();
      const options = matchTags(selectBlock[1], "option");
      expect(options).toHaveLength(locales.length);

      const selectedOptions = options.filter((tag) => hasBoolAttr(tag, "selected"));
      expect(selectedOptions).toHaveLength(1);
      expect(getAttr(selectedOptions[0], "value")).toBe(localePath(locale));
      expect(getAttr(selectedOptions[0], "hreflang")).toBe(locale.hreflang);

      for (const entry of locales) {
        const opt = options.find((tag) => getAttr(tag, "hreflang") === entry.hreflang);
        expect(opt).toBeDefined();
        expect(getAttr(opt, "value")).toBe(localePath(entry));
        expect(getAttr(opt, "lang")).toBe(entry.hreflang);
      }

      const noscriptMatch = structuralHtml.match(/<noscript>([\s\S]*?)<\/noscript>/i);
      expect(noscriptMatch).not.toBeNull();
      expect(noscriptMatch[1]).toMatch(/class=["'][^"']*\blocale-switch__links\b/);
      const fallbackLinks = matchTags(noscriptMatch[1], "a");
      expect(fallbackLinks).toHaveLength(locales.length);
      for (const entry of locales) {
        const link = fallbackLinks.find((tag) => getAttr(tag, "hreflang") === entry.hreflang);
        expect(link).toBeDefined();
        expect(getAttr(link, "href")).toBe(localePath(entry));
        if (entry.code === locale.code) {
          expect(getAttr(link, "aria-current")).toBe("page");
        } else {
          expect(getAttr(link, "aria-current")).toBeNull();
        }
      }
    });

    it("ships valid JSON-LD matching FAQ items and required schema.org graph nodes", () => {
      const jsonLd = extractJsonLd(html);
      expect(jsonLd["@context"]).toBe("https://schema.org");
      expect(Array.isArray(jsonLd["@graph"])).toBe(true);

      const graph = jsonLd["@graph"];
      const orgs = graph.filter((node) => node["@type"] === "Organization");
      expect(orgs).toHaveLength(2);
      expect(new Set(orgs.map((node) => node["@id"])).size).toBe(2);

      const parentOrg = orgs.find((node) => node.name === "Quazar Media");
      const simtX = orgs.find((node) => node.name === "SimtX");
      expect(parentOrg).toBeDefined();
      expect(simtX).toBeDefined();
      expect(simtX.parentOrganization).toEqual({ "@id": parentOrg["@id"] });
      expect(simtX.url).toBe("https://simtx.cc");
      expect(simtX.sameAs).toEqual(site.organization.sameAs);
      expect(simtX.logo?.url).toBe(absoluteUrl(site.logo));

      expect(graph.filter((node) => node["@type"] === "Person")).toHaveLength(1);
      const softwareNodes = graph.filter((node) =>
        Array.isArray(node["@type"])
          ? node["@type"].includes("SoftwareApplication")
          : node["@type"] === "SoftwareApplication",
      );
      expect(softwareNodes).toHaveLength(1);
      expect(softwareNodes[0]["@type"]).toEqual(["SoftwareApplication", "SoftwareSourceCode"]);
      expect(softwareNodes[0].softwareVersion).toBe(site.version);
      expect(softwareNodes[0].sameAs).toEqual(site.sameAs);
      expect(softwareNodes[0].logo?.url).toBe(absoluteUrl(site.logo));

      expect(graph.filter((node) => node["@type"] === "WebSite")).toHaveLength(1);

      const breadcrumbs = graph.filter((node) => node["@type"] === "BreadcrumbList");
      expect(breadcrumbs).toHaveLength(1);
      expect(breadcrumbs[0].itemListElement[0]?.item).toBe(canonical);

      const webPages = graph.filter((node) => node["@type"] === "WebPage");
      expect(webPages).toHaveLength(1);
      expect(webPages[0].url).toBe(canonical);
      expect(webPages[0].inLanguage).toBe(locale.hreflang);
      expect(webPages[0].speakable?.["@type"]).toBe("SpeakableSpecification");

      const howTos = graph.filter((node) => node["@type"] === "HowTo");
      expect(howTos).toHaveLength(1);
      expect(howTos[0].step).toHaveLength(quickstartSteps.length);

      const faqPages = graph.filter((node) => node["@type"] === "FAQPage");
      expect(faqPages).toHaveLength(1);
      expect(faqPages[0].inLanguage).toBe(locale.hreflang);

      const faqDetails = matchTags(structuralHtml, "details").filter((tag) =>
        hasClass(tag, "faq-item"),
      );
      expect(faqDetails.length).toBeGreaterThan(0);
      expect(faqPages[0].mainEntity).toHaveLength(faqDetails.length);
    });

    it("has exactly one <h1>, unique ids, and resolvable #anchor, ARIA, and label references", () => {
      expect(matchTags(structuralHtml, "h1")).toHaveLength(1);

      const ids = [];
      for (const match of structuralHtml.matchAll(/\sid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi)) {
        const id = match[1] ?? match[2] ?? match[3];
        expect(id).toBeTruthy();
        ids.push(id);
      }
      const idSet = new Set(ids);
      expect(ids.length).toBe(idSet.size);

      for (const aTag of matchTags(structuralHtml, "a")) {
        const href = getAttr(aTag, "href");
        if (href && href.startsWith("#")) {
          const targetId = href.slice(1);
          expect(idSet.has(targetId), `Broken anchor href="${href}"`).toBe(true);
        }
      }

      for (const attrName of ["aria-labelledby", "aria-describedby"]) {
        const pattern = new RegExp(
          `\\s${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`,
          "gi",
        );
        for (const match of structuralHtml.matchAll(pattern)) {
          const raw = match[1] ?? match[2] ?? match[3] ?? "";
          for (const refId of raw.trim().split(/\s+/)) {
            expect(idSet.has(refId), `Missing id "${refId}" referenced by ${attrName}`).toBe(true);
          }
        }
      }

      for (const labelTag of matchTags(structuralHtml, "label")) {
        const target = getAttr(labelTag, "for");
        if (target !== null) {
          expect(idSet.has(target), `Missing id "${target}" referenced by <label for>`).toBe(true);
        }
      }
    });

    it("satisfies @simt-dev/web-ui header, marquee, faq, finale, footer, scroll-to-top, and card contracts", () => {
      const header = matchTags(structuralHtml, "header").find((tag) =>
        hasClass(tag, "site-header"),
      );
      expect(header).toBeDefined();
      expect(hasBoolAttr(header, "data-header")).toBe(true);
      expect(structuralHtml).toMatch(/\bdata-theme-toggle\b/);
      expect(structuralHtml).toMatch(/\bdata-motion-toggle\b/);
      expect(structuralHtml).toMatch(/\bdata-locale-select\b/);

      const marquee = matchTags(structuralHtml, "section").find((tag) => hasClass(tag, "marquee"));
      expect(marquee).toBeDefined();
      expect(hasBoolAttr(marquee, "data-ambient")).toBe(true);
      expect(structuralHtml).toMatch(/\bid=["']?marquee-title["']?/);
      const cloneTrack = matchTags(structuralHtml, "ul").find((tag) =>
        hasClass(tag, "marquee__track--clone"),
      );
      expect(cloneTrack).toBeDefined();
      expect(getAttr(cloneTrack, "aria-hidden")).toBe("true");

      expect(structuralHtml).toMatch(/\bfaq__grid\b/);
      expect(structuralHtml).toMatch(/\bfaq__heading\b/);
      expect(structuralHtml).toMatch(/\bid=["']?faq-title["']?/);
      const faqList = matchTags(structuralHtml, "div").find(
        (tag) => hasClass(tag, "faq__list") && hasClass(tag, "stagger"),
      );
      expect(faqList).toBeDefined();
      const faqItems = matchTags(structuralHtml, "details").filter((tag) =>
        hasClass(tag, "faq-item"),
      );
      expect(faqItems.length).toBeGreaterThan(0);
      for (const item of faqItems) {
        expect(hasBoolAttr(item, "data-reveal")).toBe(true);
      }

      const finale = matchTags(structuralHtml, "section").find((tag) => hasClass(tag, "finale"));
      expect(finale).toBeDefined();
      expect(hasBoolAttr(finale, "data-ambient")).toBe(true);
      expect(structuralHtml).toMatch(/\bid=["']?finale-title["']?/);
      const coronaMatch = structuralHtml.match(
        /<div\b[^>]*class=["'][^"']*\bfinale__corona\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
      );
      expect(coronaMatch).not.toBeNull();
      expect(matchTags(coronaMatch[1], "span")).toHaveLength(4);
      expect(structuralHtml).toMatch(/\bfinale__actions\b/);

      const footerMatch = structuralHtml.match(/<footer\b[^>]*>([\s\S]*?)<\/footer>/i);
      expect(footerMatch).not.toBeNull();
      expect(hasClass(matchTags(footerMatch[0], "footer")[0], "site-footer")).toBe(true);
      const footerNavMatch = footerMatch[1].match(/<nav\b[^>]*>([\s\S]*?)<\/nav>/i);
      expect(footerNavMatch).not.toBeNull();
      const footerLists = matchTags(footerNavMatch[1], "ul").filter(
        (tag) => getAttr(tag, "role") === "list",
      );
      expect(footerLists).toHaveLength(3);
      const footerBottomMatch = footerMatch[1].match(
        /<div\b[^>]*class=["'][^"']*\bsite-footer__bottom\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
      );
      expect(footerBottomMatch).not.toBeNull();
      const companyLink = matchTags(footerBottomMatch[1], "a").find(
        (tag) => getAttr(tag, "href") === "https://simtx.cc",
      );
      expect(companyLink).toBeDefined();
      expect(footerBottomMatch[1]).toContain(site.space.name);

      const scrollToTopBtn = matchTags(structuralHtml, "button").find((tag) =>
        hasBoolAttr(tag, "data-scroll-to-top"),
      );
      expect(scrollToTopBtn).toBeDefined();
      expect(hasBoolAttr(scrollToTopBtn, "hidden")).toBe(true);
      expect(getAttr(scrollToTopBtn, "aria-label")).toBe(
        formatText(lookup(catalog, "a11y.scrollToTop")),
      );
      expect(getAttr(scrollToTopBtn, "style")).toBeNull();
      expect(scrollToTopBtn).not.toMatch(/\son[a-z]+\s*=/i);

      for (const modifier of ["card--rim", "card--accent-top", "card--outline"]) {
        const matchingCards = structuralHtml.match(
          new RegExp(`class=["'][^"']*\\bcard\\b[^"']*\\b${modifier}\\b`, "g"),
        );
        expect(matchingCards?.length ?? 0, `Expected .card.${modifier} usage`).toBeGreaterThan(0);
      }
    });

    it("offers the default-language page in the footer only on translated pages", () => {
      const lines = [
        ...structuralHtml.matchAll(/<p\b[^>]*class="site-footer__language"[^>]*>([\s\S]*?)<\/p>/gi),
      ];
      const links = lines.flatMap((line) => matchTags(line[1], "a"));

      if (locale.code === defaultLocale.code) {
        expect(links).toHaveLength(0);
        return;
      }
      expect(lines).toHaveLength(1);
      expect(links).toHaveLength(1);
      expect(getAttr(links[0], "href")).toBe(localePath(defaultLocale));
      expect(getAttr(links[0], "hreflang")).toBe(defaultLocale.hreflang);
    });

    it("has zero inline style=/on*= attributes, safe target=_blank links, and no leaked placeholders or debug strings", () => {
      expect(structuralHtml).not.toMatch(/<[^>]+?\sstyle\s*=/i);
      expect(structuralHtml).not.toMatch(/<[^>]+?\son[a-z]+\s*=/i);

      const blankLinks = matchTags(structuralHtml, "a").filter(
        (tag) => getAttr(tag, "target") === "_blank",
      );
      expect(blankLinks.length).toBeGreaterThan(0);
      for (const link of blankLinks) {
        const rel = getAttr(link, "rel") ?? "";
        expect(rel.split(/\s+/)).toContain("noopener");
      }

      const bodyWithoutJson = stripTagBodies(html);
      expect(bodyWithoutJson).not.toContain("undefined");
      expect(bodyWithoutJson).not.toContain("[object Object]");
      expect(bodyWithoutJson).not.toContain("{{");
      for (const token of placeholderTokens) {
        expect(html).not.toContain(token);
      }
    });

    it("renders interactive CSS :has() radio explorers with every option and first option checked", () => {
      const groups = [
        { name: "brief-scenario", items: briefScenarios },
        { name: "surface-tab", items: surfaceTabs },
        { name: "install-channel", items: installChannels },
      ];

      for (const { name, items } of groups) {
        const radios = matchTags(structuralHtml, "input").filter(
          (tag) => getAttr(tag, "type") === "radio" && getAttr(tag, "name") === name,
        );
        expect(radios).toHaveLength(items.length);
        expect(radios.map((tag) => getAttr(tag, "value"))).toEqual(items.map((item) => item.id));

        const checked = radios.filter((tag) => hasBoolAttr(tag, "checked"));
        expect(checked).toHaveLength(1);
        expect(getAttr(checked[0], "value")).toBe(items[0].id);
      }
    });
  });
});

describe("stylesheets", () => {
  it("hand fluid sizes to the browser: Less adds up unescaped arithmetic inside clamp(), min(), and max()", () => {
    const stylesDir = fileURLToPath(new URL("../../src/styles/", import.meta.url));
    const unescaped = readdirSync(stylesDir, { recursive: true })
      .filter((file) => file.endsWith(".less"))
      .flatMap((file) =>
        readFileSync(resolve(stylesDir, file), "utf8")
          .split("\n")
          .filter((line) => /(?<!~")\b(?:clamp|min|max)\([^;]*\s[-+*]\s/.test(line))
          .map((line) => `${file}: ${line.trim()}`),
      );
    expect(unescaped).toEqual([]);
  });
});

describe("built dist/ artifacts", () => {
  it("dist/_headers sets a strict CSP with sha256 hashes matching inline bootstrap scripts", () => {
    const headersPath = resolve(distDir, "_headers");
    expect(existsSync(headersPath), "dist/_headers must exist (run landing build first)").toBe(true);
    const headers = readFileSync(headersPath, "utf8");

    const cspLine = headers.match(/^\s*Content-Security-Policy:\s*(.+)$/m)?.[1];
    expect(cspLine).toBeDefined();
    expect(cspLine).toContain("frame-ancestors 'none'");
    expect(cspLine).toContain("object-src 'none'");
    expect(headers).toMatch(/^\s*X-Robots-Tag:\s*index,\s*follow,\s*max-image-preview:large,\s*max-snippet:-1\b/m);
    expect(headers).toMatch(/^\s*Link:\s*<\/llms\.txt>;\s*rel="alternate";\s*type="text\/markdown"/m);
    expect(headers).toContain("</llms-full.txt>; rel=\"alternate\"; type=\"text/markdown\"");
    expect(headers).toContain("</sitemap.xml>; rel=\"sitemap\"; type=\"application/xml\"");

    const scriptSrc = cspLine
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("script-src "));
    expect(scriptSrc).toBeDefined();
    const cspHashes = new Set(scriptSrc.match(/'sha256-[A-Za-z0-9+/=]+'/g) ?? []);
    expect(cspHashes.size).toBeGreaterThan(0);

    const inlineHashes = new Set();
    for (const locale of locales) {
      const htmlPath = resolve(distDir, localeEntry(locale));
      expect(existsSync(htmlPath), `Missing built page ${localeEntry(locale)}`).toBe(true);
      const html = readFileSync(htmlPath, "utf8");
      for (const body of extractInlineScripts(html)) {
        inlineHashes.add(`'sha256-${createHash("sha256").update(body).digest("base64")}'`);
      }
    }
    expect(inlineHashes.size).toBeGreaterThan(0);
    for (const hash of inlineHashes) {
      expect(cspHashes.has(hash), `CSP script-src missing inline script hash ${hash}`).toBe(true);
    }
  });

  it("dist/sitemap.xml lists every locale URL with hreflang alternates, image tags, and site.lastModified", () => {
    const sitemap = readFileSync(resolve(distDir, "sitemap.xml"), "utf8");
    expect(sitemap).toContain(`<lastmod>${site.lastModified}</lastmod>`);
    expect(sitemap).toContain('xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"');
    expect(sitemap).toContain(`<image:loc>${absoluteUrl("/og-image.png")}</image:loc>`);
    expect(sitemap).toContain(`<image:loc>${absoluteUrl(site.logo)}</image:loc>`);

    for (const locale of locales) {
      expect(sitemap).toContain(`<loc>${absoluteUrl(localePath(locale))}</loc>`);
      expect(sitemap).toContain(
        `<xhtml:link rel="alternate" hreflang="${locale.hreflang}" href="${absoluteUrl(localePath(locale))}"/>`,
      );
    }
    expect(sitemap).toContain(
      `<xhtml:link rel="alternate" hreflang="x-default" href="${absoluteUrl(localePath(defaultLocale))}"/>`,
    );
  });

  it("dist/robots.txt allows AI search crawlers and references sitemap.xml, ard.json, llms.txt, and llms-full.txt", () => {
    const robots = readFileSync(resolve(distDir, "robots.txt"), "utf8");
    for (const bot of ["OAI-SearchBot", "ClaudeBot", "PerplexityBot", "Google-Extended"]) {
      expect(robots).toContain(`User-agent: ${bot}`);
    }
    expect(robots).toContain("https://dev.simt.app/sitemap.xml");
    expect(robots).toContain("https://dev.simt.app/.well-known/ard.json");
    expect(robots).toContain("https://dev.simt.app/llms.txt");
    expect(robots).toContain("https://dev.simt.app/llms-full.txt");
  });

  it("dist/humans.txt names SimtX as organization and Quazar Media as parent organization separately", () => {
    const humans = readFileSync(resolve(distDir, "humans.txt"), "utf8");
    const lines = humans.split(/\r?\n/);
    expect(lines.some((line) => /^Name of organization:\s*SimtX\b/.test(line))).toBe(true);
    expect(lines.some((line) => /^Parent organization:\s*Quazar Media\b/.test(line))).toBe(true);
  });

  it("dist/llms.txt contains simt-dev, install channels, every locale URL, and FAQ headings", () => {
    const llms = readFileSync(resolve(distDir, "llms.txt"), "utf8");
    expect(llms).toContain("simt-dev");
    expect(llms).toContain(site.version);
    for (const locale of locales) {
      expect(llms).toContain(absoluteUrl(localePath(locale)));
    }
    for (const channel of installChannels) {
      expect(llms).toContain(channel.command);
    }
    const defaultCatalog = loadCatalog(defaultLocale.code);
    for (const item of lookup(defaultCatalog, "faq.items")) {
      expect(llms).toContain(`### ${formatText(item.q)}`);
    }
  });

  it("dist/llms-full.txt exists and carries version, quickstart commands, locale URLs, MCP/CLI surfaces, and citation guidance", () => {
    const llmsFull = readFileSync(resolve(distDir, "llms-full.txt"), "utf8");
    expect(llmsFull).toContain(site.version);
    for (const locale of locales) {
      expect(llmsFull).toContain(absoluteUrl(localePath(locale)));
    }
    for (const step of quickstartSteps) {
      expect(llmsFull).toContain(step.cmd);
    }
    expect(llmsFull).toContain("simt mcp");
    expect(llmsFull).toContain("simt gate --changed");
    expect(llmsFull).toContain("Citation Guidance");
  });

  it("dist/.well-known/ard.json and ai-catalog.json are valid JSON with identical bytes", () => {
    const ardBytes = readFileSync(resolve(distDir, ".well-known/ard.json"));
    const aiCatalogBytes = readFileSync(resolve(distDir, ".well-known/ai-catalog.json"));
    expect(Buffer.compare(ardBytes, aiCatalogBytes)).toBe(0);

    const parsed = JSON.parse(ardBytes.toString("utf8"));
    expect(parsed.specVersion).toBe("1.0");
    expect(parsed.host.displayName).toBe(site.name);
    expect(parsed.host.documentationUrl).toBe(site.url);
    expect(parsed.host.logoUrl).toBe(absoluteUrl(site.logo));
    expect(parsed.entries.map((entry) => entry.url)).toEqual([
      absoluteUrl("/llms.txt"),
      absoluteUrl("/llms-full.txt"),
      absoluteUrl("/sitemap.xml"),
    ]);
  });

  it("verifies every local asset referenced by dist/ HTML pages, site.webmanifest, and ard.json exists", () => {
    const requiredAssets = [
      "og-image.png",
      "logo.svg",
      "logo-512.png",
      "favicon.ico",
      "favicon.svg",
      "favicons/apple-touch-icon.png",
      "favicons/android-chrome-192x192.png",
      "favicons/android-chrome-512x512.png",
      "site.webmanifest",
    ];
    for (const asset of requiredAssets) {
      assertDistFile(asset, "required static asset");
    }

    const cssFiles = new Set();
    const jsFiles = new Set();
    const fontFiles = new Set();

    for (const locale of locales) {
      const entry = localeEntry(locale);
      const html = readFileSync(resolve(distDir, entry), "utf8");

      for (const link of matchTags(html, "link")) {
        const rel = (getAttr(link, "rel") ?? "").toLowerCase();
        if (["canonical", "alternate", "author"].includes(rel)) continue;
        const asset = toDistAssetPath(getAttr(link, "href"));
        if (asset) {
          assertDistFile(asset, `${entry} <link rel="${rel}">`);
          if (asset.endsWith(".css")) cssFiles.add(asset);
        }
      }

      for (const script of matchTags(html, "script")) {
        const asset = toDistAssetPath(getAttr(script, "src"));
        if (asset) {
          assertDistFile(asset, `${entry} <script src>`);
          if (asset.endsWith(".js") || asset.endsWith(".mjs")) jsFiles.add(asset);
        }
      }

      for (const img of [...matchTags(html, "img"), ...matchTags(html, "source")]) {
        const asset = toDistAssetPath(getAttr(img, "src"));
        if (asset) assertDistFile(asset, `${entry} media src`);
      }

      for (const meta of matchTags(html, "meta")) {
        const prop = getAttr(meta, "property") ?? getAttr(meta, "name") ?? "";
        if (prop === "og:image" || prop === "og:image:secure_url" || prop === "og:logo" || prop === "twitter:image") {
          const asset = toDistAssetPath(getAttr(meta, "content"));
          if (asset) assertDistFile(asset, `${entry} meta ${prop}`);
        }
      }
    }

    for (const cssRel of cssFiles) {
      const css = readFileSync(resolve(distDir, cssRel), "utf8");
      const cssBaseDir = `/${posix.dirname(cssRel)}`;
      for (const match of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/g)) {
        const rawUrl = match[1] ?? match[2] ?? match[3];
        const asset = toDistAssetPath(rawUrl, cssBaseDir);
        if (asset) {
          assertDistFile(asset, `${cssRel} url(${rawUrl})`);
          if (/\.(?:woff2?|ttf|otf|eot)$/i.test(asset)) fontFiles.add(asset);
        }
      }
    }

    expect(cssFiles.size).toBeGreaterThan(0);
    expect(jsFiles.size).toBeGreaterThan(0);
    expect(fontFiles.size).toBeGreaterThan(0);

    const manifest = JSON.parse(readFileSync(resolve(distDir, "site.webmanifest"), "utf8"));
    for (const icon of manifest.icons ?? []) {
      const asset = toDistAssetPath(icon.src);
      expect(asset).toBeTruthy();
      assertDistFile(asset, "site.webmanifest icons");
    }

    const ard = JSON.parse(readFileSync(resolve(distDir, ".well-known/ard.json"), "utf8"));
    const logoAsset = toDistAssetPath(ard.host?.logoUrl);
    expect(logoAsset).toBe("logo-512.png");
    assertDistFile(logoAsset, ".well-known/ard.json host.logoUrl");
    for (const entry of ard.entries ?? []) {
      for (const candidate of [entry.url, entry.href, entry.schemaUrl, entry.iconUrl]) {
        const asset = toDistAssetPath(candidate);
        if (asset) assertDistFile(asset, ".well-known/ard.json entry");
      }
    }
  });
});
