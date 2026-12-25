import { test, expect } from "@playwright/test";
import { readFile, mkdtemp } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { unzipSync } from "fflate";

async function peers(browser, count = 2) {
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
async function pair(a, b, link = false) {
  await a.locator("summary").click();
  await a.getByRole("button", { name: "Connect with QR / Code" }).click();
  await a.getByRole("button", { name: "Create QR / Code" }).click();
  await expect(a.getByRole("img", { name: /Scan to connect/ })).toBeVisible();
  const code = await a.locator(".invite strong").innerText();
  if (link) {
    const invite = new URL(await a.getByLabel("Invite link").inputValue());
    invite.hostname = "localhost";
    await b.goto(invite.href);
  } else {
    await b.locator("summary").click();
    await b.getByRole("button", { name: "Connect with QR / Code" }).click();
    await b.getByLabel("Pairing code").fill(code);
    await b.getByRole("button", { name: "Connect", exact: true }).click();
  }
  await expect(a.getByText("1 available")).toBeVisible();
  await expect(b.getByText("1 available")).toBeVisible();
  return code;
}
async function send(page, files) {
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: /Choose files/ }).click();
  await (await picker).setFiles(files);
}
test("private sessions isolate strangers, use one-time QR links and remove disconnected peers", async ({
  browser,
}) => {
  const {
    contexts,
    pages: [a, b, c, d],
  } = await peers(browser, 4);
  const usedCode = await pair(a, b, true);
  await c.locator("summary").click();
  await c.getByRole("button", { name: "Connect with QR / Code" }).click();
  await c.getByLabel("Pairing code").fill(usedCode);
  await c.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(
    c.getByText("That pairing code is invalid or expired."),
  ).toBeVisible();
  await c.getByRole("button", { name: "Close dialog" }).click();
  await pair(c, d);
  for (const page of [a, b, c, d])
    await expect(page.getByText("1 available")).toBeVisible();
  await contexts[1].close();
  await expect(a.getByText("0 available")).toBeVisible();
  await Promise.all(
    [contexts[0], contexts[2], contexts[3]].map((c) => c.close()),
  );
});
test("transfers exact bytes for text, PNG, MP4 and a 16 MiB file", async ({
  browser,
}, info) => {
  const {
    contexts,
    pages: [a, b],
  } = await peers(browser);
  await pair(a, b);
  const temp = await mkdtemp(path.join(tmpdir(), "airweb-video-"));
  const videoPath = path.join(temp, "clip.mp4");
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=green:s=32x32:d=0.2",
    "-c:v",
    "mpeg4",
    videoPath,
  ]);
  const files = [
    {
      name: "hello.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Hello Batchit"),
    },
    {
      name: "photo.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQp0AAAAASUVORK5CYII=",
        "base64",
      ),
    },
    {
      name: "clip.mp4",
      mimeType: "video/mp4",
      buffer: await readFile(videoPath),
    },
    {
      name: "large.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.alloc(16 * 1024 ** 2, 42),
    },
  ];
  await info.attach("file sizes", {
    body: JSON.stringify(
      files.map((f) => ({ name: f.name, bytes: f.buffer.length })),
    ),
    contentType: "application/json",
  });
  await send(a, files);
  await b.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(b.getByText(/Ready to download/)).toBeVisible();
  await expect(a.getByText(/Completed/)).toBeVisible();
  const preview = b.getByRole("button", { name: "Preview photo.png" });
  await preview.click();
  const lightbox = b.getByRole("dialog", { name: "photo.png" });
  await expect(lightbox).toBeVisible();
  await expect.poll(() =>
    lightbox.getByRole("img", { name: "photo.png" }).evaluate((image) => image.naturalWidth),
  ).toBeGreaterThan(0);
  await b.keyboard.press("Escape");
  await expect(preview).toBeFocused();
  for (const file of files) {
    const done = b.waitForEvent("download");
    await b.getByRole("link", { name: "Save " + file.name }).click();
    const download = await done;
    expect(download.suggestedFilename()).toBe(file.name);
    expect((await readFile(await download.path())).equals(file.buffer)).toBe(
      true,
    );
  }
  const zipDownload = b.waitForEvent("download");
  await b.getByRole("button", { name: "Download ZIP" }).click();
  const zipped = unzipSync(new Uint8Array(await readFile(await (await zipDownload).path())));
  for (const [index, file] of files.entries())
    expect(Buffer.from(zipped[`${index + 1}-${file.name}`]).equals(file.buffer)).toBe(true);
  await Promise.all(contexts.map((c) => c.close()));
});
test("decline, retry, then disconnect during approval", async ({ browser }) => {
  const {
    contexts,
    pages: [a, b],
  } = await peers(browser);
  await pair(a, b);
  await send(a, {
    name: "stop.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("stop"),
  });
  await b.getByRole("button", { name: "Decline", exact: true }).click();
  await expect(a.getByText(/Declined/)).toBeVisible();
  await a.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(
    b.getByRole("dialog", { name: "Incoming transfer" }),
  ).toBeVisible();
  await contexts[1].close();
  await expect(a.getByText(/Connection lost|Connection closed/)).toBeVisible();
  await contexts[0].close();
});
test("mobile layout and keyboard-driven dialog", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  const menuButton = page.locator("summary");
  await menuButton.click();
  const button = page.getByRole("button", { name: "Connect with QR / Code" });
  await expect(button).toBeEnabled();
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("dialog", { name: "Connect a device" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menuButton).toBeFocused();
  // Let the mobile menu scrim finish fading in after the modal dialog closes.
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    375,
  );
  await page.screenshot({
    path: "test-results/airthrow-web-mobile.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({
    path: "test-results/airthrow-web-desktop.png",
    fullPage: true,
  });
});
test("mobile Send text stays inside the visible viewport while typing", async ({ browser }) => {
  const { contexts, pages: [a, b] } = await peers(browser);
  await a.setViewportSize({ width: 390, height: 844 });
  await pair(a, b);
  await a.locator("summary").click();
  await a.getByRole("button", { name: "Send text", exact: true }).click();
  const dialog = a.getByRole("dialog", { name: "Send text" });
  const message = dialog.getByLabel("Message", { exact: true });
  await message.click();
  await a.evaluate(() => {
    const viewport = window.visualViewport;
    Object.defineProperties(viewport, {
      height: { configurable: true, value: 310 },
      offsetTop: { configurable: true, value: 70 },
    });
    viewport.dispatchEvent(new Event("resize"));
  });
  await expect.poll(() => dialog.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return rect.top >= 70 && rect.bottom <= 380 && window.scrollY === 0;
  })).toBe(true);
  await expect(message).toBeFocused();
  await message.fill("Mobile message");
  await dialog.getByRole("button", { name: "Send text", exact: true }).click();
  await expect(b.getByRole("dialog", { name: "Incoming transfer" })).toContainText("Message.txt");
  await Promise.all(contexts.map((context) => context.close()));
});

test("device tiles show badge artwork with names, without the footer", async ({
  browser,
}) => {
  const {
    contexts,
    pages: [a, b],
  } = await peers(browser);
  await b.getByRole("button", { name: "Rename device" }).click();
  await b.getByLabel("Device name").fill("Priya's iPhone");
  await b.getByRole("button", { name: "Save", exact: true }).click();
  const tile = a.locator(".peer").first();
  await expect(tile.locator(".peer-name")).toHaveText("Priya's iPhone");
  const badge = tile.locator(".peer-badge");
  await expect(badge).toHaveAttribute("src", /^\/badges\/[ab][0-8]\.webp$/);
  await expect
    .poll(() =>
      badge.evaluate((img) => img.complete && img.naturalWidth > 0),
    )
    .toBe(true);
  // The same name maps to the same drawing on both sides of the connection.
  expect(await badge.getAttribute("src")).toBe(
    await b.locator(".identity-badge").getAttribute("src"),
  );
  const aName = await a.locator(".identity strong").innerText();
  await expect(b.locator(".peer-name")).toHaveText(aName);
  expect(await b.locator(".peer-badge").getAttribute("src")).toBe(
    await a.locator(".identity-badge").getAttribute("src"),
  );
  await expect(a.locator(".bkm-root, .bkm-foot")).toHaveCount(0);
  await Promise.all(contexts.map((context) => context.close()));
});

test("signaling rejects foreign origins, malformed JSON and oversized payloads", async () => {
  const url = "ws://localhost:5181/web-signal";
  const rejected = new WebSocket(url, { origin: "https://unrelated.example" });
  await new Promise((resolve) => rejected.once("error", resolve));
  const ws = new WebSocket(url, { origin: "http://localhost:5181" });
  const next = () =>
    new Promise((resolve) =>
      ws.once("message", (bytes) => resolve(JSON.parse(bytes))),
    );
  expect((await next()).type).toBe("welcome");
  const error = next();
  ws.send("{");
  expect((await error).type).toBe("error");
  const closed = new Promise((resolve) => ws.once("close", resolve));
  ws.send("x".repeat(70000));
  expect(await closed).toBe(1009);
});
test("streams a 68 MiB file to a real writable handle beyond the memory cap", async ({
  browser,
}) => {
  const {
    contexts,
    pages: [a, b],
  } = await peers(browser);
  await pair(a, b);
  await b.evaluate(() => {
    window.showDirectoryPicker = () => navigator.storage.getDirectory();
  });
  const source = await mkdtemp(path.join(tmpdir(), "airweb-large-"));
  const filename = path.join(source, "stream.bin");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(filename, Buffer.alloc(68 * 1024 ** 2, 123));
  await send(a, filename);
  await expect(
    b.getByRole("button", { name: "Accept", exact: true }),
  ).toBeDisabled();
  await b.getByRole("button", { name: "Choose save folder" }).click();
  await expect(b.getByText(/Saved 1-stream.bin in Batchit-/)).toBeVisible({
    timeout: 45000,
  });
  const saved = await b.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    for await (const folder of root.values()) {
      const file = await (await folder.getFileHandle("1-stream.bin")).getFile();
      const bytes = await file.arrayBuffer();
      return {
        size: file.size,
        hash: Array.from(
          new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
          (x) => x.toString(16).padStart(2, "0"),
        ).join(""),
      };
    }
  });
  const { createHash } = await import("node:crypto");
  expect(saved.size).toBe(68 * 1024 ** 2);
  expect(saved.hash).toBe(
    createHash("sha256")
      .update(await readFile(filename))
      .digest("hex"),
  );
  await Promise.all(contexts.map((c) => c.close()));
});
for (const forceRelay of [false, true]) {
  test(forceRelay ? "LAN fallback transfers exact bytes when WebRTC cannot connect" : "localhost and direct LAN browsers discover each other automatically", async ({
    browser,
  }) => {
    const { networkInterfaces } = await import("node:os");
    const lan = Object.values(networkInterfaces())
      .flat()
      .find(
        (item) =>
          item.family === "IPv4" &&
          /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(item.address),
      );
    test.skip(!lan, "No private IPv4 interface");
    const contexts = await Promise.all([
      browser.newContext(),
      browser.newContext(),
    ]);
    const [a, b] = await Promise.all(contexts.map((c) => c.newPage()));
    if (forceRelay) {
      await a.addInitScript(() => {
        // Let negotiation run, but prevent either side from learning a usable address.
        const create = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends create {
          set onicecandidate(_handler) {}
          async addIceCandidate() {}
        };
      });
    }
    await Promise.all([
      a.goto("http://localhost:5181"),
      b.goto("http://" + lan.address + ":5181"),
    ]);
    await expect(a.getByText("1 available")).toBeVisible();
    await expect(b.getByText("1 available")).toBeVisible();
    const payload = forceRelay ? Buffer.alloc(3 * 1024 ** 2, 0xab) : Buffer.from("LAN transfer");
    if (forceRelay) {
      await send(a, { name: "lan.txt", mimeType: "text/plain", buffer: payload });
    } else {
      const card = a.locator(".peer");
      const dataTransfer = await a.evaluateHandle((bytes) => {
        const data = new DataTransfer();
        data.items.add(new File([new Uint8Array(bytes)], "lan.txt", { type: "text/plain" }));
        return data;
      }, Array.from(payload));
      await card.dispatchEvent("dragover", { dataTransfer });
      await expect(card.getByText("Drop to send")).toBeVisible();
      await card.dispatchEvent("drop", { dataTransfer });
      await dataTransfer.dispose();
    }
    await b.getByRole("button", { name: "Accept", exact: true }).click();
    const saving = b.waitForEvent("download");
    await b.getByRole("link", { name: "Save lan.txt" }).click();
    const saved = await saving;
    expect((await readFile(await saved.path())).equals(payload)).toBe(true);
    if (forceRelay) await expect(b.getByText("Ready to download · Local relay")).toBeVisible();
    await b.locator("summary").click();
    await b.getByRole("button", { name: "Leave nearby mode" }).click();
    await expect(a.getByText("0 available")).toBeVisible();
    await Promise.all(contexts.map((c) => c.close()));
  });
}

test("saved pairings survive reconnect, work offline and can be forgotten", async ({ browser }) => {
  const { contexts, pages: [a, b] } = await peers(browser);
  await a.locator("summary[aria-label='More options']").click();
  await a.getByRole("button", { name: "Connect with QR / Code" }).click();
  await expect(
    a.getByLabel("Remember this pairing on both devices"),
  ).toBeChecked();
  await a.getByRole("button", { name: "Create QR / Code" }).click();
  const link = new URL(await a.getByLabel("Invite link").inputValue());
  expect(link.searchParams.get("remember")).toBe("1");
  link.hostname = "localhost";
  await b.goto(link.href);
  await expect(a.locator('.peer[data-paired="true"]')).toBeVisible();
  await expect(b.locator('.peer[data-paired="true"]')).toBeVisible();
  await b.reload();
  await expect(b.locator('.peer[data-paired="true"]')).toBeVisible();

  // While the browser is offline the saved device stays visible on its own.
  const bName = await b.locator(".identity strong").innerText();
  await contexts[0].setOffline(true);
  await expect(a.locator('.app[data-online="false"]')).toBeVisible();
  const offlineTile = a.locator('.peer[data-offline="true"]');
  await expect(offlineTile).toContainText(bName);
  await expect(offlineTile).toContainText("Waiting for connection");
  await contexts[0].setOffline(false);
  await expect(a.locator('.app[data-online="true"]')).toBeVisible({
    timeout: 15000,
  });
  await expect(a.locator('.peer[data-paired="true"]')).toBeVisible();
  await expect(a.locator('.peer[data-offline="true"]')).toHaveCount(0);

  await b.locator("summary").click();
  await b.getByRole("button", { name: "Saved pairings" }).click();
  await b.getByRole("button", { name: /^Forget / }).click();
  await expect(a.locator('.peer[data-paired="true"]')).toHaveCount(0);
  await expect(b.getByText("No saved pairings on this browser.")).toBeVisible();
  await Promise.all(contexts.map((context) => context.close()));
});

test("invite links can opt out of remembering and clean the URL", async ({
  browser,
}) => {
  const { contexts, pages: [a, b] } = await peers(browser);
  await a.locator("summary").click();
  await a.getByRole("button", { name: "Connect with QR / Code" }).click();
  await a.getByLabel("Remember this pairing on both devices").uncheck();
  await a.getByRole("button", { name: "Create QR / Code" }).click();
  const link = new URL(await a.getByLabel("Invite link").inputValue());
  expect(link.searchParams.get("remember")).toBe("0");
  link.hostname = "localhost";
  await b.goto(link.href);
  await expect(a.locator(".peer")).toHaveCount(1);
  await expect(b.locator(".peer")).toHaveCount(1);
  await expect(a.locator('.peer[data-paired="true"]')).toHaveCount(0);
  await expect(b.locator('.peer[data-paired="true"]')).toHaveCount(0);
  expect(new URL(b.url()).search).toBe("");
  expect(
    await b.evaluate(() => localStorage.getItem("airweb-pairs")),
  ).toBeNull();
  await Promise.all(contexts.map((context) => context.close()));
});

test("language selection survives reload", async ({ page }) => {
  await page.goto("/");
  await page.locator("summary").click();
  await page.getByLabel("Language").selectOption("hi");
  await expect(
    page
      .locator(".options-menu")
      .getByRole("button", { name: "QR या कोड से जोड़ें" }),
  ).toBeVisible();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "hi");
  await page.locator("summary[aria-label='और विकल्प']").click();
  await page
    .locator(".options-menu")
    .getByRole("button", { name: "QR या कोड से जोड़ें" })
    .click();
  await expect(page.getByRole("dialog", { name: "डिवाइस जोड़ें" })).toBeVisible();
});

test("reload waits for presence before showing the empty discovery state", async ({ page }) => {
  let releasePresence;
  await page.routeWebSocket("**/api/web-signal", (socket) => {
    const server = socket.connectToServer();
    server.onMessage((frame) => {
      if (typeof frame === "string" && JSON.parse(frame).type === "presence" && !releasePresence) {
        releasePresence = () => socket.send(frame);
      } else {
        socket.send(frame);
      }
    });
  });
  const document = await page.goto("/");
  expect(await document.text()).toMatch(/rel="stylesheet"[^>]+href="\/assets\//);
  await expect.poll(() => Boolean(releasePresence)).toBe(true);
  await expect(page.getByText("Finding devices…", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Connect to Batchit", exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Open Batchit on another device" })).toHaveCount(0);
  releasePresence();
  await expect(page.getByText("0 available", { exact: true })).toBeVisible();
  await expect(page.getByText("Finding devices…", { exact: true })).toHaveCount(0);
});
