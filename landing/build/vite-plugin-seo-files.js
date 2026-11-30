import { createHash } from "node:crypto";
import { absoluteUrl, defaultLocale, localePath, locales, site } from "../site.config.js";
import { ecosystems, installChannels } from "../src/content.js";
import { formatText, loadCatalog, lookup } from "./i18n.js";

function urlEntry(path, alternates, lastmod) {
  const links = alternates
    .map(
      (entry) =>
        `<xhtml:link rel="alternate" hreflang="${entry.hreflang}" href="${absoluteUrl(entry.path)}"/>`,
    )
    .concat(
      `<xhtml:link rel="alternate" hreflang="x-default" href="${absoluteUrl(alternates[0].path)}"/>`,
    )
    .join("");
  return `<url><loc>${absoluteUrl(path)}</loc><lastmod>${lastmod}</lastmod>${links}</url>`;
}

function sitemap() {
  const landing = locales.map((locale) =>
    urlEntry(
      localePath(locale),
      locales.map((entry) => ({ hreflang: entry.hreflang, path: localePath(entry) })),
      site.lastModified,
    ),
  );
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${landing.join("")}</urlset>\n`;
}

function robots() {
  return `# ${site.name} public landing page. Every page here is public and may be indexed and cited.
User-agent: *
Allow: /

Sitemap: ${absoluteUrl("/sitemap.xml")}

# Agentic Resource Discovery catalog.
Agentmap: ${absoluteUrl("/.well-known/ard.json")}

# Machine-readable summary of ${site.name}, its commands, install channels and FAQ
# ${absoluteUrl("/llms.txt")}
`;
}

/** Answer-engine summary generated from the default catalog so facts never drift from the page. */
function llms() {
  const catalog = loadCatalog(defaultLocale.code);
  const t = (key) => formatText(lookup(catalog, key));
  const pages = locales
    .map((entry) => `- ${loadCatalog(entry.code).meta.languageName}: ${absoluteUrl(localePath(entry))}`)
    .join("\n");
  const channels = installChannels
    .map((channel) => `- ${t(`install.channels.${channel.id}.label`)}: \`${channel.command}\` (${t(`install.channels.${channel.id}.needs`)})`)
    .join("\n");
  const stackList = ecosystems.map((item) => item.label).join(", ");
  const faq = lookup(catalog, "faq.items")
    .map(({ q, a }) => `### ${formatText(q)}\n\n${formatText(a)}`)
    .join("\n\n");

  return `# ${site.name}

> ${t("footer.tagline")}

${t("hero.lede")}

## Key facts

- Binary: \`simt\` (installed by \`simt-dev\`).
- Architecture: deterministic, local-first, zero runtime dependencies (Node >= 24.0.0 with built-in SQLite FTS5).
- Surfaces: CLI, read-only MCP server over stdio (\`simt mcp\`), Git hooks (\`simt hooks\`), agent-tool checkpoints (\`simt agent-hooks\`), and local Studio (\`simt studio\`).
- Harnesses: Claude Code, Cursor, Codex, Gemini CLI, GitHub Copilot, OpenCode and any AGENTS.md reader.
- Detected ecosystems: ${stackList}.
- Licence: Apache-2.0.
- Publisher: ${site.publisher} via ${site.organization.name} (${site.organization.url}). Created by ${site.author.name} (${site.author.url}).

## Install channels

${channels}

## Landing pages

${pages}

## Frequently asked questions

${faq}

## Official links

- GitHub repository: ${site.links.github}
- npm package: ${site.links.npm}
- PyPI package: ${site.links.pypi}
- Architecture overview: ${site.links.architecture}
- Command reference: ${site.links.commands}
- Ecosystem matrix: ${site.links.ecosystems}
- Platform support matrix: ${site.links.support}
- SIMT App: ${site.links.simt}
- SIMT Design: ${site.links.design}

## This origin

- ${absoluteUrl("/llms.txt")}: this file.
- ${absoluteUrl("/humans.txt")}: maintainer, publisher and build facts.
- ${absoluteUrl("/.well-known/ard.json")}: Agentic Resource Discovery catalog.
- ${absoluteUrl("/sitemap.xml")}: every URL with hreflang alternates and last-modified dates.
`;
}

function humans() {
  return `/* TEAM */
Maintainer: ${site.author.name}, ${site.author.url}
Contact: ${site.author.email}

/* SITE */
Last build: ${site.lastModified}
Language: ${locales.map((locale) => locale.code).join(", ")}
Doctype: HTML5
Components: Static HTML, Less/CSS, @simt-dev/web-ui primitives, and minimal vanilla JS. No framework, no CMS.
Software: Vite, Handlebars, Cloudflare Workers serving static assets

/* SITE IDENTIFICATION */
Project: ${site.name}, an intelligence amplifier for AI coding agents
Site: ${site.url}
Repository: ${site.links.github}
Name of organization: ${site.organization.name}, ${site.organization.url}
Parent organization: ${site.publisher}

/* PRIVACY & ACCESSIBILITY */
- Zero cookies, zero analytics, zero third-party requests. Content-Security-Policy restricts resources to this origin.
- Fonts are self-hosted via Fontsource packages.
- Theme and motion preferences follow the OS and stay strictly on-device.
- Every interactive explorer degrades gracefully to native HTML controls and works without JavaScript.
`;
}

function ard() {
  const catalog = {
    specVersion: "1.0",
    host: {
      displayName: site.name,
      documentationUrl: site.url,
      logoUrl: absoluteUrl("/og-image.png"),
    },
    entries: [],
  };
  return `${JSON.stringify(catalog, null, 2)}\n`;
}

const INLINE_SCRIPT = /<script(?![^>]*\ssrc=)([^>]*)>([\s\S]*?)<\/script>/g;
const DATA_SCRIPT = /type="application\/(ld\+)?json"/;

function scriptHashes(htmlSources) {
  const hashes = new Set();
  for (const html of htmlSources) {
    for (const [, attributes, body] of html.matchAll(INLINE_SCRIPT)) {
      if (!DATA_SCRIPT.test(attributes)) {
        hashes.add(`'sha256-${createHash("sha256").update(body).digest("base64")}'`);
      }
    }
  }
  return [...hashes].join(" ");
}

function headers(hashes) {
  const csp = [
    "default-src 'self'",
    `script-src 'self' ${hashes}`,
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
  return `/*
  Content-Security-Policy: ${csp}
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()
  Cross-Origin-Opener-Policy: same-origin

/assets/*
  Cache-Control: public, max-age=31536000, immutable

/robots.txt
  Cache-Control: public, max-age=3600, must-revalidate

/sitemap.xml
  Cache-Control: public, max-age=3600, must-revalidate

/llms.txt
  Cache-Control: public, max-age=3600, must-revalidate

/humans.txt
  Cache-Control: public, max-age=86400, must-revalidate

/.well-known/*.json
  Content-Type: application/json; charset=utf-8
  Cache-Control: public, max-age=3600, must-revalidate
  X-Content-Type-Options: nosniff
`;
}

const textFiles = {
  "sitemap.xml": { type: "application/xml", body: sitemap },
  "robots.txt": { type: "text/plain", body: robots },
  "llms.txt": { type: "text/plain", body: llms },
  "humans.txt": { type: "text/plain", body: humans },
  ".well-known/ard.json": { type: "application/json", body: ard },
  ".well-known/ai-catalog.json": { type: "application/json", body: ard },
};

export function seoFiles() {
  return {
    name: "simt:seo-files",

    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const file = textFiles[(req.url ?? "").split("?")[0].slice(1)];
        if (!file) {
          next();
          return;
        }
        res.setHeader("Content-Type", `${file.type}; charset=utf-8`);
        res.end(file.body());
      });
    },

    generateBundle: {
      order: "post",
      handler(_, bundle) {
        for (const [fileName, file] of Object.entries(textFiles)) {
          this.emitFile({ type: "asset", fileName, source: file.body() });
        }
        const html = Object.values(bundle)
          .filter((output) => output.type === "asset" && output.fileName.endsWith(".html"))
          .map((output) => String(output.source));
        this.emitFile({ type: "asset", fileName: "_headers", source: headers(scriptHashes(html)) });
      },
    },
  };
}
