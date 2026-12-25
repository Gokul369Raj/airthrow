self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith("airthrow-shell-") ||
      key === "airthrow-share-inbox").map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("notificationclick", (event) => {
  const notification = event.notification;
  const action = event.action || "open";
  const data = notification.data || {};
  notification.close();
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const sameOrigin = windows.filter((client) => {
        try {
          return new URL(client.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });
      const existing =
        sameOrigin.find((client) => new URL(client.url).pathname === "/") ||
        sameOrigin[0];
      let target = existing;
      if (target) {
        try {
          await target.focus();
        } catch {}
      } else {
        target = await self.clients.openWindow("/");
      }
      if (target && action !== "open") {
        target.postMessage({
          type: "airthrow-notification",
          action,
          job: data.job || null,
          from: data.from || null,
        });
      }
    })(),
  );
});

