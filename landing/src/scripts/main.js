import {
  detectPerformance,
  initLocaleSelect,
  initMotion,
  initPointerScene,
  initScrollToTop,
  initTheme,
  observeReveals,
  pauseOffscreen,
  trackHeader,
  trackSections,
} from "@simt-dev/web-ui";
import { createBrowserStorage } from "@simt-dev/web-ui/storage";
import { initCopyButtons } from "./copy.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function readClientMessages() {
  const el = document.getElementById("client-messages");
  if (!el?.textContent) return {};
  try {
    return JSON.parse(el.textContent);
  } catch {
    return {};
  }
}

const messages = readClientMessages();
const storage = createBrowserStorage();

detectPerformance();
initTheme($("[data-theme-toggle]"), { key: "simt-dev:theme", messages, storage });
initMotion($("[data-motion-toggle]"), { key: "simt-dev:motion", messages, storage });
initLocaleSelect($("[data-locale-select]"));
initScrollToTop($("[data-scroll-to-top]"), { focusTarget: $(".brand") });

trackHeader($("[data-header]"));
trackSections($$("[data-nav-link]"));
observeReveals($$("[data-reveal]"));
pauseOffscreen($$("[data-ambient]"));

const prism = $("[data-prism]");
if (prism) {
  initPointerScene({
    area: prism.closest(".hero"),
    bounds: prism,
    spotlight: prism,
    tilt: prism.querySelector("[data-prism-stage]"),
  });
}

initCopyButtons($$("[data-copy]"), messages);
