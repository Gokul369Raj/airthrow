import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const jobId = (n) => n.toString(16).padStart(32, "0");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function openSignal(port = 5181) {
  const ws = new WebSocket(`ws://localhost:${port}/web-signal`, {
    origin: `http://localhost:${port}`,
  });
  const inbox = [];
  const waiters = [];
  ws.on("message", (data, binary) => {
    if (binary) return;
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    const index = waiters.findIndex((waiter) => waiter.match(message));
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    } else {
      inbox.push(message);
    }
  });
  const waitFor = (match, timeout = 4000) => {
    const index = inbox.findIndex(match);
    if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { match, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const at = waiters.indexOf(waiter);
        if (at >= 0) waiters.splice(at, 1);
        reject(
          new Error(
            `Timed out waiting for signaling message; buffered: ${inbox
              .map((item) => item.type)
              .join(", ")}`,
          ),
        );
      }, timeout);
      waiters.push(waiter);
    });
  };
  return {
    ws,
    inbox,
    waitFor,
    send: (message) => ws.send(JSON.stringify(message)),
  };
}

async function peer(port, name, kind = "desktop") {
  const client = openSignal(port);
  const welcome = await client.waitFor((m) => m.type === "welcome");
  client.id = welcome.id;
  client.send({ type: "identify", name, kind, savedPairs: [] });
  await client.waitFor((m) => m.type === "presence");
  return client;
}

/** Put peers in one room so eligibility does not depend on LAN interfaces. */
async function roomPeers(port, names) {
  const host = await peer(port, names[0]);
  host.send({ type: "create-room" });
  const { roomCode } = await host.waitFor(
    (m) => m.type === "presence" && m.roomCode,
  );
  const rest = [];
  for (const name of names.slice(1)) {
    const client = await peer(port, name);
    client.send({ type: "join-room", code: roomCode });
    await client.waitFor(
      (m) => m.type === "presence" && m.roomCode === roomCode,
    );
    rest.push(client);
  }
  const last = rest.at(-1);
  for (const client of [host, ...rest.slice(0, -1)]) {
    await client.waitFor(
      (m) => m.type === "presence" && m.devices.some((d) => d.id === last.id),
    );
  }
  return [host, ...rest];
}

test("instant request protocol relays immediately and enforces busy, decline, accept and cancel rules", async () => {
  const [a, b, c] = await roomPeers(5181, [
    "Protocol Sender",
    "Protocol Receiver",
    "Protocol Third",
  ]);
  const files = [
    { name: "notes.txt", size: 12, type: "text/plain", extra: "stripped" },
  ];

  a.send({ type: "ping" });
  expect((await a.waitFor((m) => m.type === "pong")).type).toBe("pong");

  const started = Date.now();
  a.send({
    type: "request",
    target: b.id,
    job: jobId(1),
    files,
    totalSize: 999999,
    injected: "ignored",
  });
  const incoming = await b.waitFor(
    (m) => m.type === "request" && m.job === jobId(1),
  );
  expect(Date.now() - started).toBeLessThan(1000);
  expect(incoming).toMatchObject({
    from: a.id,
    name: "Protocol Sender",
    kind: "desktop",
    totalSize: 12,
  });
  expect(incoming.files).toEqual([
    { name: "notes.txt", size: 12, type: "text/plain" },
  ]);
  expect(incoming.expiresAt).toBeGreaterThan(Date.now() + 50000);
  expect(incoming).not.toHaveProperty("injected");

  // Only one pending request per receiver.
  c.send({ type: "request", target: b.id, job: jobId(2), files });
  const busy = await c.waitFor(
    (m) => m.type === "request-error" && m.job === jobId(2),
  );
  expect(busy.message).toMatch(/already reviewing/);

  // The sender and bystanders cannot answer their own request.
  a.send({ type: "request-response", job: jobId(1), accept: true });
  c.send({ type: "request-response", job: jobId(1), accept: true });
  await sleep(120);
  expect(
    a.inbox.some((m) => m.type === "request-result" && m.job === jobId(1)),
  ).toBe(false);

  b.send({ type: "request-response", job: jobId(1), accept: false });
  const declined = await a.waitFor(
    (m) => m.type === "request-result" && m.job === jobId(1),
  );
  expect(declined).toMatchObject({ accepted: false, from: b.id });

  // Accept, then prove only the approved sender can withdraw the approval.
  a.send({ type: "request", target: b.id, job: jobId(3), files });
  await b.waitFor((m) => m.type === "request" && m.job === jobId(3));
  c.send({ type: "request-response", job: jobId(3), accept: true });
  await sleep(120);
  expect(
    a.inbox.some((m) => m.type === "request-result" && m.job === jobId(3)),
  ).toBe(false);
  b.send({ type: "request-response", job: jobId(3), accept: true });
  const accepted = await a.waitFor(
    (m) => m.type === "request-result" && m.job === jobId(3),
  );
  expect(accepted).toMatchObject({ accepted: true, from: b.id });

  c.send({ type: "request-cancel", job: jobId(3), target: b.id });
  await sleep(150);
  expect(
    b.inbox.some((m) => m.type === "request-closed" && m.job === jobId(3)),
  ).toBe(false);
  a.send({ type: "request-cancel", job: jobId(3), target: b.id });
  const cancelled = await b.waitFor(
    (m) => m.type === "request-closed" && m.job === jobId(3),
  );
  expect(cancelled).toMatchObject({ from: a.id, reason: "cancelled" });

  // Malformed requests fail fast with explicit errors.
  const invalid = [
    [{ type: "request", target: b.id, job: "short", files }, null],
    [{ type: "request", target: "missing-device", job: jobId(14), files }, jobId(14)],
    [{ type: "request", target: b.id, job: jobId(15), files: [] }, jobId(15)],
    [
      {
        type: "request",
        target: b.id,
        job: jobId(16),
        files: [{ name: "x.txt", size: -1, type: "text/plain" }],
      },
      jobId(16),
    ],
    [
      {
        type: "request",
        target: b.id,
        job: jobId(17),
        files: [{ name: "a".repeat(256), size: 1, type: "text/plain" }],
      },
      jobId(17),
    ],
    [
      {
        type: "request",
        target: b.id,
        job: jobId(18),
        files: Array.from({ length: 65 }, (_, index) => ({
          name: `file-${index}.txt`,
          size: 1,
          type: "text/plain",
        })),
      },
      jobId(18),
    ],
  ];
  for (const [message, job] of invalid) {
    a.send(message);
    const error = await a.waitFor(
      (m) => m.type === "request-error" && m.job === job,
    );
    expect(error.message).toBeTruthy();
  }
  await Promise.all([a, b, c].map((client) => client.ws.close()));
});

test("request rate limit stops request flooding", async () => {
  const [sender, receiver] = await roomPeers(5181, [
    "Flood Sender",
    "Flood Receiver",
  ]);
  const files = [{ name: "rate.txt", size: 1, type: "text/plain" }];
  for (let i = 1; i <= 13; i++) {
    const job = jobId(300 + i);
    sender.send({ type: "request", target: receiver.id, job, files });
    if (i <= 12) {
      await receiver.waitFor((m) => m.type === "request" && m.job === job);
      receiver.send({ type: "request-response", job, accept: false });
      const result = await sender.waitFor(
        (m) => m.type === "request-result" && m.job === job,
      );
      expect(result.accepted).toBe(false);
    } else {
      const error = await sender.waitFor(
        (m) => m.type === "request-error" && m.job === job,
      );
      expect(error.message).toMatch(/Too many transfer requests/);
      expect(
        receiver.inbox.some((m) => m.type === "request" && m.job === job),
      ).toBe(false);
    }
  }
  await Promise.all([sender, receiver].map((client) => client.ws.close()));
});

test("unanswered requests expire promptly and reject late acceptance", async () => {
  const port = 5197;
  const serverPath = fileURLToPath(new URL("../server.mjs", import.meta.url));
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      AIRWEB_PORT: String(port),
      AIRWEB_HOST: "127.0.0.1",
      AIRWEB_NEARBY: "0",
      AIRWEB_REQUEST_TTL_MS: "700",
    },
    stdio: "ignore",
  });
  try {
    let healthy = false;
    for (let attempt = 0; attempt < 80 && !healthy; attempt++) {
      if (child.exitCode !== null) throw Error("Test server exited early");
      try {
        const response = await fetch(`http://127.0.0.1:${port}/healthz`);
        healthy = response.ok;
      } catch {
        await sleep(50);
      }
    }
    expect(healthy).toBe(true);
    const [sender, receiver] = await roomPeers(port, [
      "Expiry Sender",
      "Expiry Receiver",
    ]);
    const job = jobId(77);
    const started = Date.now();
    sender.send({
      type: "request",
      target: receiver.id,
      job,
      files: [{ name: "ttl.txt", size: 3, type: "text/plain" }],
    });
    const request = await receiver.waitFor(
      (m) => m.type === "request" && m.job === job,
    );
    expect(request.expiresAt - started).toBeGreaterThan(350);
    expect(request.expiresAt - started).toBeLessThan(1500);

    const senderResult = await sender.waitFor(
      (m) => m.type === "request-result" && m.job === job,
      3000,
    );
    expect(senderResult).toMatchObject({ accepted: false, reason: "expired" });
    const receiverClosed = await receiver.waitFor(
      (m) => m.type === "request-closed" && m.job === job,
      3000,
    );
    expect(receiverClosed).toMatchObject({
      from: sender.id,
      reason: "expired",
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(600);
    expect(elapsed).toBeLessThan(2500);

    receiver.send({ type: "request-response", job, accept: true });
    await sleep(150);
    expect(
      sender.inbox.some((m) => m.type === "request-result" && m.job === job),
    ).toBe(false);
    await Promise.all([sender, receiver].map((client) => client.ws.close()));
  } finally {
    child.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      sleep(2000),
    ]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
});

async function browserPeers(browser, count = 2) {
  const contexts = await Promise.all(
    Array.from({ length: count }, () => browser.newContext()),
  );
  const pages = await Promise.all(contexts.map((context) => context.newPage()));
  await Promise.all(
    pages.map(async (page) => {
      await page.goto("http://localhost:5181");
      await expect(page.locator('.app[data-online="true"]')).toBeVisible();
    }),
  );
  return { contexts, pages };
}

test("receiver gets an instant request, hidden-tab notification, and notification actions work", async ({
  browser,
}) => {
  const { contexts, pages: [sender, receiver] } = await browserPeers(browser);
  await receiver.context().grantPermissions(["notifications"], {
    origin: "http://localhost:5181",
  });
  const senderName = await sender.locator(".identity strong").innerText();

  await receiver.evaluate(async () => {
    await navigator.serviceWorker.ready;
    window.__shown = [];
    localStorage.setItem("airweb-notifications", "1");
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    });
    ServiceWorkerRegistration.prototype.showNotification = async function (
      title,
      options,
    ) {
      window.__shown.push({ title, ...options });
    };
  });

  async function sendFile(name, body) {
    const picker = sender.waitForEvent("filechooser");
    await sender.getByRole("button", { name: /Choose files/ }).first().click();
    await (await picker).setFiles({
      name,
      mimeType: "text/plain",
      buffer: Buffer.from(body),
    });
  }

  const started = Date.now();
  await sendFile("instant.txt", "hello instant");
  await expect(receiver.getByRole("dialog", { name: "Incoming transfer" })).toBeVisible({
    timeout: 2000,
  });
  expect(Date.now() - started).toBeLessThan(2000);
  // Nothing moves before the receiver accepts.
  await expect(sender.getByText(/Awaiting approval/).first()).toBeVisible();
  const dialog = receiver.getByRole("dialog", { name: "Incoming transfer" });
  await expect(dialog).toContainText("wants to send 1 file");
  await expect(dialog).toContainText("instant.txt");
  await expect(dialog).toContainText("Expires in");
  await expect(receiver).toHaveTitle(
    new RegExp(`${senderName} wants to send instant\\.txt`),
  );
  await receiver.waitForFunction(() => window.__shown.length > 0);
  const shown = await receiver.evaluate(() => window.__shown.at(-1));
  expect(shown.title).toBe("Incoming Batchit transfer");
  expect(shown.body).toContain(senderName);
  expect(shown.body).toContain("instant.txt");
  expect(shown.body).toContain("Tap to accept or decline.");
  expect(shown.tag).toBe("airthrow-incoming");
  expect(shown.actions).toEqual([
    { action: "accept", title: "Accept" },
    { action: "decline", title: "Decline" },
  ]);
  expect(shown.data.job).toMatch(/^[a-f0-9]{32}$/);

  // Accept straight from the notification without touching the page.
  await receiver.evaluate(() => {
    const data = window.__shown.at(-1).data;
    navigator.serviceWorker.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "airthrow-notification", action: "accept", ...data },
      }),
    );
  });
  await expect(dialog).toHaveCount(0);
  await expect(receiver.getByText("Ready to download")).toBeVisible();
  await expect(receiver).toHaveTitle("Batchit — Voice rooms and file sharing");
  await receiver.getByRole("button", { name: "Preview instant.txt" }).click();
  await expect(receiver.getByLabel("Received text")).toHaveValue("hello instant");
  await receiver.getByRole("button", { name: "Close dialog" }).click();

  // A second request can be declined from the notification.
  await sendFile("decline-me.txt", "no thanks");
  await expect(dialog).toBeVisible({ timeout: 2000 });
  await receiver.waitForFunction(() => window.__shown.length > 1);
  await receiver.evaluate(() => {
    const data = window.__shown.at(-1).data;
    navigator.serviceWorker.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "airthrow-notification", action: "decline", ...data },
      }),
    );
  });
  await expect(dialog).toHaveCount(0);
  await expect(sender.getByText(/Declined/).first()).toBeVisible();
  await Promise.all(contexts.map((context) => context.close()));
});

test("dropping files on the page shows the drop overlay and starts the instant request", async ({
  browser,
}) => {
  const { contexts, pages: [sender, receiver] } = await browserPeers(browser);
  const peerName = await receiver.locator(".identity strong").innerText();
  await expect(sender.getByRole("button", { name: `${peerName} — Choose files` })).toBeVisible();
  await sender.evaluate(() => {
    const data = new DataTransfer();
    data.items.add(new File(["dropped bytes"], "dropped.txt", { type: "text/plain" }));
    window.__drop = data;
    document.body.dispatchEvent(
      new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: data }),
    );
  });
  const overlay = sender.locator(".drop-overlay");
  await expect(overlay).toBeVisible();
  await expect(overlay).toContainText(`Drop to send to ${peerName}`);
  await sender.evaluate(() => {
    document.body.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer: window.__drop,
      }),
    );
  });
  await expect(overlay).toHaveCount(0);
  await expect(receiver.getByRole("dialog", { name: "Incoming transfer" })).toBeVisible();
  await expect(receiver.getByRole("dialog")).toContainText("dropped.txt");
  await receiver.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(receiver.getByText("Ready to download")).toBeVisible();
  await receiver.getByRole("button", { name: "Preview dropped.txt" }).click();
  await expect(receiver.getByLabel("Received text")).toHaveValue("dropped bytes");
  await Promise.all(contexts.map((context) => context.close()));
});

test("in-app QR scanner joins a pairing invite from the camera feed", async ({
  browser,
}) => {
  const { contexts, pages: [a, b] } = await browserPeers(browser);
  await a.locator("summary").click();
  await a.getByRole("button", { name: "Connect with QR / Code" }).click();
  await a.getByRole("button", { name: "Create QR / Code" }).click();
  const link = new URL(await a.getByLabel("Invite link").inputValue());
  link.hostname = "localhost";

  await b.addInitScript(() => {
    window.__qrValue = "https://example.com/not-an-invite";
    window.BarcodeDetector = class {
      async detect() {
        return window.__qrValue ? [{ rawValue: window.__qrValue }] : [];
      }
    };
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const context = canvas.getContext("2d");
    setInterval(() => {
      context.fillStyle = "#000";
      context.fillRect(0, 0, 64, 64);
    }, 40);
    navigator.mediaDevices.getUserMedia = async () => canvas.captureStream(12);
  });
  await b.reload();
  await expect(b.locator('.app[data-online="true"]')).toBeVisible();
  await b.locator("summary[aria-label='More options']").click();
  await b.getByRole("button", { name: "Connect with QR / Code" }).click();
  await b.getByRole("button", { name: "Scan QR code" }).click();
  await expect(b.getByLabel("QR camera preview")).toBeVisible();
  await expect(
    b.getByText("That QR code is not an Batchit invite."),
  ).toBeVisible();

  await b.evaluate((value) => {
    window.__qrValue = value;
  }, link.href);
  await expect(a.getByText("1 available")).toBeVisible();
  await expect(b.getByText("1 available")).toBeVisible();
  await expect(b.getByRole("dialog", { name: "Connect a device" })).toHaveCount(0);
  await Promise.all(contexts.map((context) => context.close()));
});

test("production server allows mic and location while retiring the offline shell", async ({
  page,
  request,
  context,
}) => {
  const health = await request.get("/healthz");
  expect(health.status()).toBe(200);
  const headers = health.headers();
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["referrer-policy"]).toBe("no-referrer");
  expect(headers["x-frame-options"]).toBe("DENY");
  expect(headers["cross-origin-opener-policy"]).toBe("same-origin");
  expect(headers["permissions-policy"]).toContain("camera=(self)");
  expect(headers["content-security-policy"]).toContain("default-src 'self'");
  expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(headers["content-security-policy"]).toContain("object-src 'none'");
  expect(headers["content-security-policy"]).toContain("connect-src 'self'");

  const pageResponse = await request.get("/");
  expect(pageResponse.status()).toBe(200);
  expect(pageResponse.headers()["content-security-policy"]).toContain(
    "script-src 'self'",
  );
  const html = await pageResponse.text();
  const assetPath = html.match(/\/assets\/index-[^"]+\.js/)?.[0];
  expect(assetPath).toBeTruthy();
  const asset = await request.get(assetPath);
  expect(asset.status()).toBe(200);
  expect(asset.headers()["cache-control"]).toContain("immutable");
  expect(asset.headers()["content-type"]).toContain("javascript");

  const badge = await request.get("/badges/a0.webp");
  expect(badge.status()).toBe(200);
  expect(badge.headers()["content-type"]).toContain("image/webp");
  expect(badge.headers()["cache-control"]).toContain("max-age=604800");

  const worker = await request.get("/share-worker.js");
  expect(worker.headers()["cache-control"]).toContain("no-store");
  expect(worker.headers()["service-worker-allowed"]).toBe("/");
  expect((await request.get("/..%2f..%2fpackage.json")).status()).toBe(404);
  expect((await request.post("/", { data: "x" })).status()).toBe(405);

  await page.goto("/");
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await page.reload();
  await expect(page.locator('.app[data-online="true"]')).toBeVisible();
  expect(headers["permissions-policy"]).toContain("microphone=(self)");
  expect(headers["permissions-policy"]).toContain("geolocation=(self)");
  await expect(page.locator('link[rel="manifest"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Find Nearby Users" })).toBeVisible();
  expect(await page.evaluate(() => caches.keys())).not.toContain("airthrow-shell-v3");
});
