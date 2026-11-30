import { defineConfig } from "vite";
import { ViteMinifyPlugin } from "vite-plugin-minify";
import { localePages } from "./build/vite-plugin-locale-pages.js";
import { seoFiles } from "./build/vite-plugin-seo-files.js";

export default defineConfig({
  plugins: [localePages(), seoFiles(), ViteMinifyPlugin({ minifyCSS: false })],
  build: {
    target: "es2022",
    cssMinify: "lightningcss",
  },
  dev: {
    sourcemap: { css: true },
  },
  server: { port: 5179 },
  preview: { port: 4179 },
});
