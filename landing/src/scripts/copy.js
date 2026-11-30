const COPY_RESET_MS = 1800;

async function copyText(text, doc = globalThis.document) {
  if (globalThis.navigator?.clipboard?.writeText) {
    try {
      await globalThis.navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback when Clipboard API is restricted.
    }
  }

  if (!doc?.body || typeof doc.execCommand !== "function") {
    return false;
  }

  const textarea = doc.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.insetBlockStart = "-9999px";
  textarea.style.opacity = "0";
  doc.body.appendChild(textarea);
  textarea.select();

  let copied = false;
  try {
    copied = doc.execCommand("copy");
  } catch {
    copied = false;
  } finally {
    textarea.remove();
  }
  return copied;
}

export function initCopyButtons(buttons = [], messages = {}) {
  const targets = [...(buttons ?? [])].filter(Boolean);
  if (!targets.length) return () => {};

  const timers = new Map();
  const cleanups = [];

  for (const button of targets) {
    const initialLabel = button.getAttribute("aria-label") ?? "";
    const copyLabel = messages.copyCommand || initialLabel;
    const copiedLabel = messages.copied || "Copied";

    const onClick = async () => {
      const value = button.dataset.copy;
      if (!value) return;

      const ok = await copyText(value, button.ownerDocument);
      if (!ok) return;

      const priorTimer = timers.get(button);
      if (priorTimer) clearTimeout(priorTimer);

      button.classList.add("is-copied");
      if (copiedLabel) button.setAttribute("aria-label", copiedLabel);

      const status = button.parentElement?.querySelector("[data-copy-status]");
      if (status) status.textContent = copiedLabel;

      const timer = setTimeout(() => {
        timers.delete(button);
        button.classList.remove("is-copied");
        if (copyLabel) button.setAttribute("aria-label", copyLabel);
        if (status) status.textContent = "";
      }, COPY_RESET_MS);

      timers.set(button, timer);
    };

    button.addEventListener("click", onClick);
    cleanups.push(() => button.removeEventListener("click", onClick));
  }

  return () => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const cleanup of cleanups) cleanup();
  };
}
