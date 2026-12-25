import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { attachWebSignaling } from "./signaling.mjs";
const root = fileURLToPath(new URL(".", import.meta.url));
export default defineConfig(({ mode }) => ({
  root,
  plugins: [
    react(),
    {
      name: "airthrow-web-signaling",
      configureServer(server) {
        attachWebSignaling(server.httpServer, {
          AIRWEB_NEARBY: "1",
          ...loadEnv(mode, root, "AIRWEB_"),
          ...process.env,
        });
        server.middlewares.use("/healthz", (_, response) => response.end("ok"));
      },
    },
  ],
  server: {
    host: "0.0.0.0",
    port: 5180,
    strictPort: true,
    fs: { allow: [fileURLToPath(new URL(".", import.meta.url))] },
  },
  build: { outDir: "dist" },
}));
