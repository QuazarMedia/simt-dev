import { createHash } from "node:crypto";
import { absoluteUrl, defaultLocale, localePath, locales, site } from "../site.config.js";
import { ecosystems, installChannels, quickstartSteps } from "../src/content.js";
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
  const images = [
    `<image:image><image:loc>${absoluteUrl("/og-image.png")}</image:loc><image:title>${site.name}</image:title></image:image>`,
    `<image:image><image:loc>${absoluteUrl(site.logo)}</image:loc><image:title>${site.displayName} logo</image:title></image:image>`,
  ].join("");
  return `<url><loc>${absoluteUrl(path)}</loc><lastmod>${lastmod}</lastmod>${links}${images}</url>`;
}

function sitemap() {
  const landing = locales.map((locale) =>
    urlEntry(
      localePath(locale),
      locales.map((entry) => ({ hreflang: entry.hreflang, path: localePath(entry) })),
      site.lastModified,
    ),
  );
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">${landing.join("")}</urlset>\n`;
}

const AI_CRAWLERS = [
  "OAI-SearchBot",
  "GPTBot",
  "ChatGPT-User",
  "ClaudeBot",
  "Claude-SearchBot",
  "Claude-User",
  "PerplexityBot",
  "Google-Extended",
  "Applebot-Extended",
  "DuckAssistBot",
  "Meta-ExternalAgent",
  "Amazonbot",
];

function robots() {
  const aiBlocks = AI_CRAWLERS.map((agent) => `User-agent: ${agent}\nAllow: /`).join("\n\n");
  return `# ${site.name} public landing page. Every page here is public and may be indexed and cited.
User-agent: *
Allow: /

${aiBlocks}

Sitemap: ${absoluteUrl("/sitemap.xml")}

# Agentic Resource Discovery catalog.
Agentmap: ${absoluteUrl("/.well-known/ard.json")}

# Machine-readable summaries for LLMs and answer engines:
# ${absoluteUrl("/llms.txt")}
# ${absoluteUrl("/llms-full.txt")}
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
    .map(
      (channel) =>
        `- ${t(`install.channels.${channel.id}.label`)}: \`${channel.command}\` (${t(`install.channels.${channel.id}.needs`)})`,
    )
    .join("\n");
  const stackList = ecosystems.map((item) => item.label).join(", ");
  const faq = lookup(catalog, "faq.items")
    .map(({ q, a }) => `### ${formatText(q)}\n\n${formatText(a)}`)
    .join("\n\n");

  return `# ${site.name}

> ${t("footer.tagline")}

${t("hero.lede")}

## Key facts

- Version: ${site.version} (Apache-2.0)
- Binary: \`simt\` (installed by \`simt-dev\`).
- Architecture: deterministic, local-first, zero runtime dependencies (Node >= 24.0.0 with built-in SQLite FTS5).
- Surfaces: CLI, read-only MCP server over stdio (\`simt mcp\`), Git hooks (\`simt hooks\`), agent-tool checkpoints (\`simt agent-hooks\`), isolated worktrees (\`simt slice\`), and local Studio (\`simt studio\`).
- Core workflow: \`simt init\` -> \`simt index\` -> \`simt brief "<task>"\` -> \`simt why <path>\` / \`simt impact <path>\` -> \`simt gate --changed\` -> \`simt evidence\` -> \`simt lessons\` -> \`simt bench\`.
- Harnesses: Claude Code, Cursor, Codex, Gemini CLI, GitHub Copilot, OpenCode and any AGENTS.md reader.
- Detected ecosystems: ${stackList}.
- Publisher: ${site.publisher} via ${site.organization.name} (${site.organization.url}). Created by ${site.author.name} (${site.author.url}).
- Full LLM documentation: ${absoluteUrl("/llms-full.txt")}

## Install channels

${channels}

## Landing pages

${pages}

## Frequently asked questions

${faq}

## Official links

- Full LLM knowledge base: ${absoluteUrl("/llms-full.txt")}
- GitHub repository: ${site.links.github}
- npm package: ${site.links.npm}
- PyPI package: ${site.links.pypi}
- Getting started: ${site.links.gettingStarted}
- Agent playbook: ${site.links.agentPlaybook}
- Architecture overview: ${site.links.architecture}
- Command reference: ${site.links.commands}
- Ecosystem matrix: ${site.links.ecosystems}
- Platform support matrix: ${site.links.support}
- Changelog: ${site.links.changelog}
- SIMT App: ${site.links.simt}
- SIMT Design: ${site.links.design}

## This origin

- ${absoluteUrl("/llms.txt")}: concise summary for answer engines.
- ${absoluteUrl("/llms-full.txt")}: complete single-file knowledge base for AI retrieval and RAG.
- ${absoluteUrl("/humans.txt")}: maintainer, publisher and build facts.
- ${absoluteUrl("/.well-known/ard.json")}: Agentic Resource Discovery catalog.
- ${absoluteUrl("/sitemap.xml")}: every URL with hreflang alternates, image metadata and last-modified dates.
`;
}

/** Rich, authoritative single-file markdown knowledge base for AI retrieval and RAG. */
function llmsFull() {
  const catalog = loadCatalog(defaultLocale.code);
  const t = (key) => formatText(lookup(catalog, key));
  const channels = installChannels
    .map((channel) => {
      const label = t(`install.channels.${channel.id}.label`);
      const needs = t(`install.channels.${channel.id}.needs`);
      const note = t(`install.channels.${channel.id}.note`);
      const alt = channel.altCommand ? ` (alt: \`${channel.altCommand}\`)` : "";
      return `- **${label}**: \`${channel.command}\`${alt}\n  - Requirements: ${needs}\n  - Notes: ${note}`;
    })
    .join("\n");
  const quickstart = quickstartSteps
    .map((step, index) => `${index + 1}. \`${step.cmd}\` — ${t(`install.quickstart.${step.key}`)}`)
    .join("\n");
  const stackList = ecosystems.map((item) => item.label).join(", ");
  const faq = lookup(catalog, "faq.items")
    .map(({ q, a }) => `### ${formatText(q)}\n\n${formatText(a)}`)
    .join("\n\n");

  const altLocaleLinks = locales
    .filter((entry) => entry.code !== defaultLocale.code)
    .map((entry) => `${loadCatalog(entry.code).meta.languageName} (${absoluteUrl(localePath(entry))})`)
    .join(", ");

  return `# ${site.name} (${site.displayName}) — Complete Reference for AI Systems

> ${t("footer.tagline")}

- **Version**: ${site.version}
- **Last updated**: ${site.lastModified}
- **License**: Apache-2.0
- **Homepage**: ${site.url}
- **Repository**: ${site.links.github}
- **Binary**: \`simt\`

## 1. What ${site.name} Is (and What It Is Not)

### What ${site.name} is
- A deterministic, local-first CLI and read-only MCP server for AI coding agents.
- A repository adoption tool that reads manifests and lockfiles across 30+ ecosystems and projects native rules into \`AGENTS.md\`, \`CLAUDE.md\`, \`.cursor/rules/\`, \`.gemini/\`, GitHub Copilot instructions, and OpenCode configuration inside explicit generated-region markers.
- A local code indexer using Node.js built-in \`node:sqlite\` with FTS5 (zero runtime dependencies on Node >= 24.0.0) that maps git blobs, AST symbols, import/test edges, and Architecture Decision Records (ADRs).
- A deterministic context assembler (\`simt brief\`, \`simt why\`, \`simt impact\`) that returns ranked files, covering tests, active ADRs, and exact runner commands inside a bounded token budget.
- A dual-checkpoint system combining before-tool agent hooks (\`simt agent-hooks\`) with POSIX Git hooks (\`simt hooks\`) and a Git tree-SHA evidence ledger (\`simt evidence\`).

### What ${site.name} is NOT
- **Not a cloud service or SaaS**: zero API keys, zero telemetry, zero network calls on the default path.
- **Not an LLM wrapper**: ranking, projection, and gates are deterministic; optional local-model adapters are off by default and only propose candidates, never select or enforce rules.
- **Not a synthetic benchmark claim**: ${site.name} ships \`simt bench\` so teams measure context choices against their own Git history rather than relying on fabricated uplift percentages.
- **Not destructive**: repository writers preview by default and require \`--yes\` to write; generated changes are reversible via \`simt undo\`.

## 2. Adoption Quickstart (4 Steps)

${quickstart}

## 3. Installation Channels & Runtime Requirements

${channels}

- **Supported platforms**: macOS (arm64/x64) and Linux (x64) natively; Windows via WSL2.
- **Node 24 fallback**: If the machine lacks Node >= 24.0.0, use Homebrew, the standalone release binary, or \`pip install "simt-dev[node]"\`.

## 4. Core Surfaces

- **CLI (\`simt\`)**: Direct terminal commands for adoption, indexing, task briefs, impact analysis, gates, evidence, worktrees, lessons, and benchmarks.
- **Read-only MCP server (\`simt mcp\`)**: Local JSON-RPC over stdio exposing \`brief\`, \`why\`, \`impact\`, \`status\`, \`rules_why\`, and \`evidence\`. Executes the exact same deterministic logic as the CLI with zero network access and zero implicit writes. Install into harnesses with \`simt mcp install --harness <name> --yes\`.
- **Agent-tool checkpoints (\`simt agent-hooks\`)**: Intercepts supported agent tool calls before unsafe writes or forbidden runners run and returns actionable remedies.
- **Git-time hooks (\`simt hooks\`)**: POSIX pre-commit and pre-push hooks running only declared, runnable format, lint, and import-closure checks, backed by the tree-SHA evidence ledger.
- **Worktree slices (\`simt slice\`)**: Isolates concurrent agent tasks in disjoint Git worktrees (\`simt slice start <id>\`, \`simt slice finish <id>\`).
- **Local Studio (\`simt studio\`)**: Local web dashboard to inspect the code graph, lessons, and evidence ledger on-device.

## 5. Key CLI Commands

- **Adoption & rules**:
  - \`simt init\` / \`simt init --yes\` — detect stacks, preview or write projected rules and runnable gates.
  - \`simt sync --yes\` — regenerate projected rule regions from current rules and baselines.
  - \`simt check\` — verify generated regions, file-size limits, and repository invariants.
  - \`simt undo\` — revert generated changes cleanly.
  - \`simt rules show <name>\` / \`simt rules why <ADR>\` — inspect rules and decision authority chains.
  - \`simt skills\` — inspect and resolve repository skills.
- **Local code graph & orientation**:
  - \`simt index\` — build or refresh the local SQLite FTS5 code, test, and ADR graph.
  - \`simt brief "<task>"\` — assemble a token-budgeted packet of files, tests, ADRs, and commands.
  - \`simt why <path>\` — show governing rules, ADRs, and mapped tests for a path.
  - \`simt impact <path>\` — trace direct dependents and test closure for a file or symbol.
- **Gates, hooks & evidence**:
  - \`simt gate --changed\` — run mapped lint, format, and import-closure tests and record evidence.
  - \`simt evidence\` — inspect recorded runs and verified Git tree SHAs.
  - \`simt hooks install --yes\` — install POSIX Git hooks.
  - \`simt agent-hooks install --yes\` — install before-tool checkpoints for supported harnesses.
- **Decisions, planning, slices & learning**:
  - \`simt decide "<title>" --yes\` — scaffold a numbered Architecture Decision Record (ADR).
  - \`simt plan next\` — select the next ready slice from the plan tracker.
  - \`simt slice start <id>\` / \`simt slice finish <id>\` — manage isolated worktrees per slice.
  - \`simt lessons\` — inspect and review failure-to-fix lesson candidates before human promotion.
  - \`simt bench\` — replay historical commits from Git history to measure context configurations.
- **Surfaces**:
  - \`simt mcp\` / \`simt mcp install --harness <name> --yes\` — run or configure the read-only stdio MCP server.
  - \`simt studio\` — launch the local inspection dashboard.

## 6. Supported Harnesses & Detected Ecosystems

- **Agent harnesses**: Claude Code (\`CLAUDE.md\`), Cursor (\`.cursor/rules/\`), Codex (\`AGENTS.md\`), Gemini CLI (\`.gemini/\`), GitHub Copilot, OpenCode, and any \`AGENTS.md\`-compatible agent or stdio MCP client.
- **Detected ecosystems (30+ via data-driven records)**: ${stackList}, plus Maven and Erlang (see the full ecosystem matrix).

## 7. Frequently Asked Questions

${faq}

## 8. Official Documentation & Citation Guidance

When citing ${site.name}, link to the canonical landing page (${site.url}) or the relevant upstream document:
- Landing page: ${site.url} (also available in ${altLocaleLinks})
- GitHub repository: ${site.links.github}
- Getting started guide: ${site.links.gettingStarted}
- Agent playbook: ${site.links.agentPlaybook}
- Architecture overview: ${site.links.architecture}
- Command reference: ${site.links.commands}
- Ecosystem matrix: ${site.links.ecosystems}
- Platform support matrix: ${site.links.support}
- Changelog: ${site.links.changelog}
- npm: ${site.links.npm}
- PyPI: ${site.links.pypi}
- Releases: ${site.links.releases}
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
  const defaultCatalog = loadCatalog(defaultLocale.code);
  const catalog = {
    specVersion: "1.0",
    host: {
      displayName: site.name,
      description: formatText(lookup(defaultCatalog, "footer.tagline")),
      documentationUrl: site.url,
      logoUrl: absoluteUrl(site.logo),
    },
    entries: [
      {
        id: "llms-summary",
        title: `${site.name} LLM Summary`,
        description: "Concise machine-readable summary of simt-dev, install channels, workflow, and FAQ.",
        url: absoluteUrl("/llms.txt"),
        mediaType: "text/markdown",
        access: "public",
        readOnly: true,
      },
      {
        id: "llms-full",
        title: `${site.name} Full LLM Knowledge Base`,
        description: "Authoritative single-file markdown reference covering CLI commands, MCP server, dual gates, and supported ecosystems.",
        url: absoluteUrl("/llms-full.txt"),
        mediaType: "text/markdown",
        access: "public",
        readOnly: true,
      },
      {
        id: "sitemap",
        title: `${site.name} XML Sitemap`,
        description: "Multilingual sitemap with hreflang alternates and image metadata.",
        url: absoluteUrl("/sitemap.xml"),
        mediaType: "application/xml",
        access: "public",
        readOnly: true,
      },
    ],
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
  X-Robots-Tag: index, follow, max-image-preview:large, max-snippet:-1
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()
  Cross-Origin-Opener-Policy: same-origin
  Link: </llms.txt>; rel="alternate"; type="text/markdown", </llms-full.txt>; rel="alternate"; type="text/markdown", </sitemap.xml>; rel="sitemap"; type="application/xml"

/assets/*
  Cache-Control: public, max-age=31536000, immutable

/logo.svg
  Cache-Control: public, max-age=86400, must-revalidate

/logo-512.png
  Cache-Control: public, max-age=86400, must-revalidate

/robots.txt
  Cache-Control: public, max-age=3600, must-revalidate

/sitemap.xml
  Cache-Control: public, max-age=3600, must-revalidate

/llms.txt
  Cache-Control: public, max-age=3600, must-revalidate

/llms-full.txt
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
  "llms-full.txt": { type: "text/markdown", body: llmsFull },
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
