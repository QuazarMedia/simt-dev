import { resolve } from "node:path";
import { localeEntry, localePath, locales } from "../site.config.js";
import { renderPage, templatesDir } from "./render.js";

/**
 * Renders one static HTML page per locale from the shared template.
 * In build, each page is a virtual HTML entry (`index.html`, `fr/index.html`, `ar/index.html`);
 * in dev, middleware renders the exact same page on request so dev and prod share one renderer.
 */
export function localePages() {
  const pages = new Map();

  return {
    name: "simt:locale-pages",
    enforce: "pre",

    config(config) {
      const root = resolve(config.root ?? process.cwd());
      const input = Object.fromEntries(
        locales.map((locale) => [locale.code, resolve(root, localeEntry(locale))]),
      );
      return { appType: "mpa", build: { rolldownOptions: { input } } };
    },

    configResolved(config) {
      for (const locale of locales) {
        pages.set(resolve(config.root, localeEntry(locale)), locale.code);
      }
    },

    resolveId(id) {
      return pages.has(id) ? id : null;
    },

    load(id) {
      const code = pages.get(id);
      return code ? renderPage(code) : null;
    },

    configureServer(server) {
      const localesDir = resolve(server.config.root, "locales");
      server.watcher.add([templatesDir, localesDir]);
      server.watcher.on("change", (file) => {
        if (file.startsWith(templatesDir) || file.startsWith(localesDir)) {
          server.ws.send({ type: "full-reload" });
        }
      });

      server.middlewares.use(async (req, res, next) => {
        const path = (req.url ?? "/").split("?")[0];
        const locale = locales.find(
          (entry) => path === localePath(entry) || path === `/${localeEntry(entry)}`,
        );
        if (!locale) {
          const slashless = locales.find((entry) => `${path}/` === localePath(entry));
          if (slashless) {
            res.writeHead(301, { Location: localePath(slashless) }).end();
            return;
          }
          next();
          return;
        }
        try {
          const html = await server.transformIndexHtml(path, renderPage(locale.code), req.originalUrl);
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(html);
        } catch (error) {
          next(error);
        }
      });
    },
  };
}
