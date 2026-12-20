// Understudy: in an isolated instance a test answers what the app would ask
// the operating system (a file dialog's choice, a confirmation). The app asks
// `window.__understudyStandIns.answer(kind, request)` where it would present
// the native panel; the global exists only in an isolated instance.
(() => {
  const answer = (kind, request) =>
    window.__TAURI_INTERNALS__.invoke("plugin:understudy|stand_in", { kind, request: request ?? null });
  Object.defineProperty(window, "__understudyStandIns", {
    configurable: false,
    enumerable: false,
    value: Object.freeze({ answer }),
  });
})();
