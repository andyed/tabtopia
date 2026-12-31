// Runs in <head>, before the first paint. The static markup is the treemap
// view; without this, every new tab painted that view and then swapped to Home
// once the modules had loaded. chrome.storage is asynchronous, so the setting
// is mirrored in localStorage by start-page-recognition.js.
(() => {
  let home = true;
  try { home = localStorage.getItem("tabtopiaHomeTakeoverMirror") !== "off"; } catch { /* keep the default */ }
  if (location.hash === "#/treemap") home = false;
  if (location.hash === "#/home") home = true;
  if (!home) return;
  document.documentElement.classList.add("home-boot");
  // Start the last-view read now so it is usually settled when Home's module runs.
  const read = globalThis.chrome?.storage?.session?.get?.("tabtopiaHomeModelV1");
  read?.catch?.(() => {});
  window.tabtopiaHomeBootRead = read || null;
  // Same for the prediction: it must be here before Home's first content paint
  // or the page goes without it.
  const likely = globalThis.chrome?.runtime?.sendMessage?.({ action: "getLikelyTab" });
  likely?.catch?.(() => {});
  window.tabtopiaLikelyTabRead = likely || null;
})();
