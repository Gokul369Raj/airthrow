import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });

async function guest(browser, name, latitude) {
  const context = await browser.newContext({
    permissions: ["microphone", "geolocation"],
    geolocation: { latitude, longitude: 77.6, accuracy: 30 },
    acceptDownloads: true,
  });
  const page = await context.newPage();
  await page.addInitScript((name) => localStorage.setItem("airweb-name", name), name);
  await page.goto("http://localhost:5181");
  await page.getByRole("button", { name: "Find Nearby Users" }).click();
  return { context, page, dialog: page.getByRole("dialog", { name: "Discussions" }) };
}

test("4 km discovery and moderated voice, text, reaction and file sharing", async ({ browser }) => {
  const [host, guestNear, far] = await Promise.all([
    guest(browser, "Room host", 12.97),
    guest(browser, "Nearby guest", 12.99),
    guest(browser, "Remote guest", 13.04),
  ]);
  await guestNear.page.keyboard.press("Escape");
  await guestNear.page.getByRole("button", { name: "Rename device" }).click();
  const profile = guestNear.page.getByRole("dialog", { name: "Edit profile" });
  await profile.getByRole("radio", { name: "Avatar 2", exact: true }).focus();
  await profile.getByRole("radio", { name: "Avatar 2", exact: true }).press("Space");
  await profile.getByRole("button", { name: "Save", exact: true }).click();
  await guestNear.page.reload();
  await expect(guestNear.page.locator(".identity-badge")).toHaveAttribute("src", "/badges/a1.webp");
  await expect(guestNear.page.getByRole("button", { name: "Pair with QR or code" })).toHaveCount(0);
  await guestNear.page.getByRole("button", { name: "Find Nearby Users" }).click();
  for (const client of [host, guestNear, far])
    await expect(client.dialog.getByRole("button", { name: "Hide my location", exact: true })).toBeVisible();
  await expect(host.dialog.getByRole("button", { name: "Voice chat with Nearby guest", exact: true })).toBeVisible();
  await expect(host.dialog.getByRole("button", { name: "Voice chat with Nearby guest", exact: true }).locator("img"))
    .toHaveAttribute("src", "/badges/a1.webp");
  await expect(host.dialog.getByRole("button", { name: "Voice chat with Remote guest", exact: true })).toHaveCount(0);
  await expect(host.dialog.getByRole("region", { name: "Nearby results" })).toHaveText("Hide my location");
  await expect(host.dialog.getByText("People within 4 km", { exact: true })).toHaveCount(0);
  await expect(host.page.locator(".devices").getByText("Nearby guest", { exact: true })).toHaveCount(0);
  await host.dialog.getByRole("region", { name: "Nearby results" }).getByRole("button", { name: "Hide my location" }).click();
  await expect(host.dialog.getByRole("region", { name: "Nearby results" })).toHaveCount(0);
  await expect(guestNear.dialog.getByRole("button", { name: "Voice chat with Room host" })).toHaveCount(0);
  await host.page.keyboard.press("Escape");
  await host.page.getByRole("button", { name: "Find Public Rooms" }).click();
  await host.dialog.getByRole("button", { name: "Create Room", exact: true }).click();
  await host.dialog.getByLabel("Discussion topic").fill("Community discussion");
  await host.dialog.getByRole("button", { name: "Create room", exact: true }).click();
  const hostRoom = host.page.getByRole("dialog", { name: "Voice room" });
  const guestRoom = guestNear.page.getByRole("dialog", { name: "Voice room" });
  await expect(hostRoom.getByRole("heading", { name: "Community discussion" })).toBeVisible();
  await hostRoom.getByRole("button", { name: "People and room settings" }).click();
  await far.dialog.getByRole("button", { name: "Close dialog" }).click();
  await far.page.getByRole("button", { name: "Find Public Rooms" }).click();
  await expect(far.dialog.getByText("Community discussion", { exact: true })).toBeVisible();
  await far.dialog.getByRole("button", { name: "Request to join" }).click();
  await expect(far.page.getByRole("dialog", { name: "Voice room" })).toHaveCount(0);
  await hostRoom.getByRole("button", { name: "block Remote guest", exact: true }).click();
  await far.dialog.getByRole("button", { name: "Request to join" }).click();
  await expect(far.dialog.getByText("The room admin blocked this device.")).toBeVisible();

  await guestNear.page.keyboard.press("Escape");
  await guestNear.page.getByRole("button", { name: "Find Public Rooms" }).click();
  await guestNear.dialog.getByRole("button", { name: "Request to join" }).click();
  await hostRoom.getByRole("button", { name: "approve Nearby guest", exact: true }).click();
  await expect(guestRoom.getByRole("button", { name: "Mute mic", exact: true })).toBeVisible();
  await expect.poll(() => hostRoom.locator("audio").first().evaluate((node) => node.srcObject?.getAudioTracks().length, null, { timeout: 1000 }).catch(() => 0), { timeout: 12000 }).toBe(1);
  await guestRoom.getByRole("button", { name: "Mute mic", exact: true }).click();
  await expect(guestRoom.getByRole("button", { name: "Turn mic on", exact: true })).toBeVisible();
  await hostRoom.getByLabel("Message the room").fill("Welcome to the room");
  await hostRoom.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(guestRoom.getByRole("log").getByText("Welcome to the room", { exact: true })).toBeVisible();
  await hostRoom.getByRole("button", { name: "Emoji and reactions" }).click({ delay: 550 });
  await hostRoom.getByRole("button", { name: "Send 👍 reaction", exact: true }).click();
  await expect(guestRoom.locator(".voice-person").filter({ hasText: "Room host" }).locator(".voice-reaction")).toHaveText("👍");
  await hostRoom.getByRole("button", { name: "Message", exact: true }).click();
  await expect(hostRoom.getByText("To Nearby guest", { exact: false })).toBeVisible();
  const picker = host.page.waitForEvent("filechooser");
  await hostRoom.getByRole("button", { name: "Send a file" }).click();
  await (await picker).setFiles({ name: "room.txt", mimeType: "text/plain", buffer: Buffer.from("discussion attachment") });
  await guestNear.page.getByRole("button", { name: "Accept", exact: true }).click();
  const download = guestNear.page.waitForEvent("download");
  await guestRoom.getByRole("link", { name: "Save room.txt" }).click();
  expect(await readFile(await (await download).path(), "utf8")).toBe("discussion attachment");
  await host.page.reload();
  await expect(hostRoom).toBeVisible();
  await hostRoom.getByRole("button", { name: "People and room settings" }).click();
  await hostRoom.getByRole("button", { name: "Remove Nearby guest" }).click();
  await expect(guestNear.page.getByText("The admin removed you from the room.")).toBeVisible();
  await Promise.all([host, guestNear, far].map(({ context }) => context.close()));
});

test("nearby card starts a private voice call and location survives automatic reconnect", async ({ browser }) => {
  const [a, b] = await Promise.all([
    guest(browser, "Nearby Caller A", 12.97),
    guest(browser, "Nearby Caller B", 12.99),
  ]);
  for (const client of [a, b]) {
    await expect(client.dialog.getByRole("button", { name: "Hide my location", exact: true })).toBeVisible();
  }
  await b.page.keyboard.press("Escape");

  const call = a.dialog.getByRole("region", { name: "Nearby results" })
    .getByRole("button", { name: "Voice chat with Nearby Caller B", exact: true });
  await expect(call).toBeVisible();
  await b.context.setOffline(true);
  await expect(b.page.locator('.app[data-online="false"]')).toBeVisible();
  await expect(call).toHaveCount(0);
  await b.context.setOffline(false);
  await expect(b.page.locator('.app[data-online="true"]')).toBeVisible();
  await expect(call).toBeVisible();
  await call.click();

  const invite = b.page.getByRole("dialog", { name: "Incoming voice call" });
  await expect(invite).toContainText("Nearby Caller A wants to talk to you.");
  await expect(b.page.getByRole("dialog", { name: "Voice room" })).toHaveCount(0);
  await invite.getByRole("button", { name: "Accept call", exact: true }).click();
  const caller = a.page.getByRole("dialog", { name: "Private voice call" });
  const callee = b.page.getByRole("dialog", { name: "Private voice call" });
  await expect(caller.getByRole("heading", { name: "Nearby Caller B", exact: true })).toBeVisible();
  await expect(callee.getByRole("heading", { name: "Nearby Caller A", exact: true })).toBeVisible();
  await expect(caller.getByRole("button", { name: "People and room settings" })).toHaveCount(0);
  async function layout(page, stage) {
    return page.evaluate((isDirect) => {
      const stage = document.querySelector(isDirect ? ".voice-stage[data-direct=true]" : ".voice-stage");
      return [".voice-avatar", ".voice-composer"].map((selector) => {
        const rect = stage.querySelector(selector).getBoundingClientRect();
        return [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)];
      });
    }, await stage.getAttribute("data-direct") === "true");
  }
  const initialLayout = await layout(a.page, caller);
  await expect(caller.getByRole("button", { name: "Mute mic", exact: true })).toBeVisible();
  await expect.poll(() => layout(a.page, caller)).toEqual(initialLayout);
  await caller.getByRole("button", { name: "Mute mic", exact: true }).click();
  await b.page.setViewportSize({ width: 390, height: 844 });
  const messageField = callee.getByLabel("Message Nearby Caller A");
  await messageField.click();
  await b.page.evaluate(() => {
    const viewport = window.visualViewport;
    Object.defineProperties(viewport, {
      height: { configurable: true, value: 292 },
      offsetTop: { configurable: true, value: 85 },
    });
    viewport.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("scroll"));
  });
  await expect.poll(() => callee.evaluate((stage) => {
    const input = stage.querySelector(".voice-composer input").getBoundingClientRect();
    return {
      top: Math.round(stage.getBoundingClientRect().top),
      inputVisible: input.top >= 85 && input.bottom <= 377,
      documentScroll: window.scrollY,
      dialogScroll: stage.scrollTop,
    };
  })).toEqual({ top: 85, inputVisible: true, documentScroll: 0, dialogScroll: 0 });
  await expect(messageField).toBeFocused();
  await messageField.fill("Hello");
  await callee.getByRole("button", { name: "Emoji and reactions" }).click();
  await callee.getByRole("button", { name: "Add 👍 to message" }).click();
  await callee.getByRole("button", { name: "Send message" }).click();
  await expect(caller.getByRole("log").getByText("Hello👍", { exact: true })).toBeVisible();
  await expect.poll(() => layout(a.page, caller)).toEqual(initialLayout);

  await a.context.setOffline(true);
  await expect(a.page.locator(".app")).toHaveAttribute("data-online", "false");
  await expect(caller).toBeVisible();
  await expect(caller.getByText("Reconnecting…", { exact: true })).toBeVisible();
  await expect.poll(() => layout(a.page, caller)).toEqual(initialLayout);
  await a.context.setOffline(false);
  await expect(a.page.locator(".app")).toHaveAttribute("data-online", "true");
  await expect(caller).toBeVisible();

  await callee.getByRole("button", { name: "End call", exact: true }).click();
  await expect(caller).toHaveCount(0);
  await Promise.all([a.context.close(), b.context.close()]);
});

test("landing fits phone and laptop and Nearby asks for location in one tap", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.geolocation.getCurrentPosition = (success) => {
      setTimeout(() => success({ coords: { latitude: 12.97, longitude: 77.6, accuracy: 20 } }), 500);
    };
  });
  await page.goto("/");
  const nearby = page.getByRole("button", { name: "Find Nearby Users" });
  await expect(nearby).toBeEnabled();
  await expect(page.getByRole("button", { name: "Create Room", exact: true })).toHaveCount(0);
  for (const [width, height] of [[320, 568], [390, 844], [1366, 768]]) {
    await page.setViewportSize({ width, height });
    const viewport = await page.evaluate(() => ({
      width: document.documentElement.scrollWidth,
      height: document.documentElement.scrollHeight,
    }));
    expect(viewport).toEqual({ width, height });
  }
  await nearby.click();
  await expect(page.getByRole("status").filter({ hasText: "Searching for people" })).toBeVisible();
  await expect(page.getByText("Your emoji", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Hide my location" })).toBeVisible();
});

test("approved room guests outside nearby range exchange audio in both directions", async ({ browser }) => {
  const relayOnly = process.env.BATCHIT_TEST_TURN_ONLY === "1";
  const clients = await Promise.all([["Room audio host", 28.61], ["Room audio guest", 12.97]].map(async ([name, latitude]) => {
    const context = await browser.newContext({
      permissions: ["geolocation", "microphone"],
      geolocation: { latitude, longitude: 77.6, accuracy: 30 },
    });
    const page = await context.newPage();
    await page.addInitScript(({ name, relayOnly }) => {
      localStorage.setItem("airweb-name", name);
      const NativePeerConnection = window.RTCPeerConnection;
      window.testVoiceConnections = [];
      window.RTCPeerConnection = class extends NativePeerConnection {
        constructor(config) {
          super(relayOnly ? { ...config, iceTransportPolicy: "relay" } : config);
          window.testVoiceConnections.push(this);
        }
      };
    }, { name, relayOnly });
    await page.goto("/");
    await page.getByRole("button", { name: "Find Public Rooms" }).click();
    return { context, page };
  }));
  const [host, guest] = clients;
  try {
    await host.page.getByRole("button", { name: "Create Room", exact: true }).click();
    await host.page.getByLabel("Discussion topic").fill("Two-way audio check");
    await host.page.getByRole("button", { name: "Create room", exact: true }).click();
    const hostRoom = host.page.getByRole("dialog", { name: "Voice room" });
    const guestRoom = guest.page.getByRole("dialog", { name: "Voice room" });
    await hostRoom.getByRole("button", { name: "People and room settings" }).click();
    await guest.page.locator(".discussion-person").filter({ hasText: "Two-way audio check" })
      .getByRole("button", { name: "Request to join" }).click();
    await hostRoom.getByRole("button", { name: "approve Room audio guest" }).click();
    await hostRoom.getByRole("button", { name: "People and room settings" }).click();
    await Promise.all([hostRoom, guestRoom].map((room) => expect(room.getByRole("button", { name: "Mute mic" })).toBeVisible()));
    await Promise.all(clients.map(({ page }) => expect.poll(() => page.evaluate(async (requireRelay) => {
      const connections = [];
      for (const connection of window.testVoiceConnections) {
        const reports = await connection.getStats();
        const list = [...reports.values()];
        const receiving = list.some((report) => report.type === "inbound-rtp" &&
          report.kind === "audio" && report.bytesReceived > 1024 && report.totalAudioEnergy > 0);
        const sending = list.some((report) => report.type === "outbound-rtp" &&
          report.kind === "audio" && report.bytesSent > 1024);
        const transport = list.find((report) => report.type === "transport" && report.selectedCandidatePairId);
        const pair = reports.get(transport?.selectedCandidatePairId);
        const relayed = reports.get(pair?.localCandidateId)?.candidateType === "relay" &&
          reports.get(pair?.remoteCandidateId)?.candidateType === "relay";
        if (connection.connectionState === "connected" && sending && receiving && (!requireRelay || relayed))
          return true;
        connections.push({
          connection: connection.connectionState,
          ice: connection.iceConnectionState,
          localCandidates: list.filter((report) => report.type === "local-candidate").map((report) => report.candidateType),
          sending, receiving, relayed,
        });
      }
      return connections;
    }, relayOnly), { timeout: 20000 }).toBe(true)));
  } finally {
    await Promise.all(clients.map(({ context }) => context.close()));
  }
});

test("voice still reaches a distant room member when WebRTC cannot connect (relayed audio)", async ({ browser }) => {
  // The relay-enabled server (port 5182) accepts relayed audio frames. Forcing
  // iceTransportPolicy=relay with no TURN server makes every direct P2P path
  // unusable, which is exactly what happens behind symmetric NAT / CGNAT.
  const origin = "http://localhost:5182";
  const clients = await Promise.all([["Relay host", 28.61], ["Relay guest", 12.97]].map(async ([name, latitude]) => {
    const context = await browser.newContext({
      permissions: ["geolocation", "microphone"],
      geolocation: { latitude, longitude: 77.6, accuracy: 30 },
    });
    const page = await context.newPage();
    await page.addInitScript(({ name }) => {
      localStorage.setItem("airweb-name", name);
      const Native = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends Native {
        constructor(config) {
          super({ ...config, iceTransportPolicy: "relay" });
        }
      };
      window.__relayAudio = { starts: 0, energy: 0 };
      const createSource = window.AudioContext.prototype.createBufferSource;
      window.AudioContext.prototype.createBufferSource = function () {
        const node = createSource.call(this);
        const start = node.start.bind(node);
        node.start = (...args) => {
          window.__relayAudio.starts++;
          try {
            const samples = node.buffer.getChannelData(0);
            for (let i = 0; i < samples.length; i += 16) window.__relayAudio.energy += Math.abs(samples[i]);
          } catch {}
          return start(...args);
        };
        return node;
      };
    }, { name });
    await page.goto(`${origin}/`);
    await page.getByRole("button", { name: "Find Public Rooms" }).click();
    return { context, page };
  }));
  const [host, guest] = clients;
  try {
    await host.page.getByRole("button", { name: "Create Room", exact: true }).click();
    await host.page.getByLabel("Discussion topic").fill("Relayed audio room");
    await host.page.getByRole("button", { name: "Create room", exact: true }).click();
    const hostRoom = host.page.getByRole("dialog", { name: "Voice room" });
    const guestRoom = guest.page.getByRole("dialog", { name: "Voice room" });
    await hostRoom.getByRole("button", { name: "People and room settings" }).click();
    await guest.page.locator(".discussion-person").filter({ hasText: "Relayed audio room" })
      .getByRole("button", { name: "Request to join" }).click();
    await hostRoom.getByRole("button", { name: "approve Relay guest" }).click();
    await hostRoom.getByRole("button", { name: "People and room settings" }).click();
    await Promise.all([hostRoom, guestRoom].map((room) => expect(room.getByRole("button", { name: "Mute mic" })).toBeVisible()));
    await expect(guestRoom.locator(".voice-person").filter({ hasText: "Relay host" })).toHaveAttribute("data-audio", "relay", { timeout: 12000 });
    await expect(hostRoom.locator(".voice-person").filter({ hasText: "Relay guest" })).toHaveAttribute("data-audio", "relay", { timeout: 12000 });
    await expect(guestRoom.locator(".voice-person").filter({ hasText: "Relay host" })).toContainText("Relayed audio");
    for (const client of clients) {
      await expect.poll(() => client.page.evaluate(() => window.__relayAudio.starts), { timeout: 12000 }).toBeGreaterThan(9);
      await expect.poll(() => client.page.evaluate(() => window.__relayAudio.energy), { timeout: 12000 }).toBeGreaterThan(1);
    }
  } finally {
    await Promise.all(clients.map(({ context }) => context.close()));
  }
});
