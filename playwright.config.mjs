import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./tests",
  testMatch: "*.spec.mjs",
  workers: 1,
  timeout: 60000,
  use: {
    baseURL: "http://localhost:5181",
    channel: process.env.PLAYWRIGHT_CHANNEL || "chrome",
    acceptDownloads: true,
  },
  webServer: [
    {
      command: "AIRWEB_PORT=5181 AIRWEB_NEARBY=1 npm run start",
      cwd: new URL(".", import.meta.url).pathname,
      url: "http://localhost:5181/healthz",
    },
    {
      // Relay-enabled instance for the voice relay fallback test (Internet relay).
      command: "AIRWEB_PORT=5182 AIRWEB_NEARBY=1 AIRWEB_INTERNET_RELAY=1 npm run start",
      cwd: new URL(".", import.meta.url).pathname,
      url: "http://localhost:5182/healthz",
    },
  ],
});
