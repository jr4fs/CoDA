import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";

const dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react(), tailwindcss()],

  envDir: path.resolve(dirname, ".."),

  resolve: {
    alias: {
      "@": path.resolve(dirname, "src"),
      "@common": path.resolve(dirname, "../common/src"),
    },
  },

  server: {
    host: true,
    allowedHosts: true,
    proxy: {
      "/api": process.env.API_PROXY_TARGET || "http://127.0.0.1:8080",
      "/embedding": "http://127.0.0.1:8000",
      "/anonymize": "http://127.0.0.1:8000",
      "/chat": "http://127.0.0.1:8000",
      "/inference": "http://127.0.0.1:8000",
    },
  },
});
