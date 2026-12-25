// Understudy: keeps what an isolated instance's page logs, with the errors no
// one caught, so a test reads them although nobody has the inspector open.
// Every line still reaches the console as before.
(() => {
  const MAX_TEXT = 8192;
  const levels = { debug: "debug", log: "info", info: "info", warn: "warn", error: "error" };
  let queue = [];

  const text = (value) => {
    if (typeof value === "string") return value;
    if (value instanceof Error) {
      // WebKit's `stack` leaves the message out; Chromium's starts with it.
      const head = String(value);
      const stack = value.stack || "";
      return stack.startsWith(head) ? stack : stack ? `${head}\n${stack}` : head;
    }
    if (typeof value === "object" && value !== null) {
      try {
        return JSON.stringify(value) ?? String(value);
      } catch {
        // Cyclic, or a getter threw.
        return Object.prototype.toString.call(value);
      }
    }
    return String(value);
  };

  const flush = () => {
    const entries = queue;
    queue = [];
    window.__TAURI_INTERNALS__.invoke("plugin:understudy|console", { entries }).catch(() => {
      // The page is going away, or the app is: no one reads these lines any
      // more. Logging the failure here would queue another one.
    });
  };

  const keep = (level, values) => {
    let line = values.map(text).join(" ");
    if (line.length > MAX_TEXT) line = `${line.slice(0, MAX_TEXT)}…`;
    if (queue.length === 0) setTimeout(flush, 0);
    queue.push({ time: Date.now(), level, text: line });
  };

  for (const [method, level] of Object.entries(levels)) {
    const original = console[method];
    console[method] = (...values) => {
      original.apply(console, values);
      keep(level, values);
    };
  }
  window.addEventListener("error", (event) => {
    // A resource that failed to load is an event of its element, without a message.
    if (event.message) keep("error", ["Uncaught", event.error ?? event.message]);
  });
  window.addEventListener("unhandledrejection", (event) => keep("error", ["Uncaught (in promise)", event.reason]));
})();
