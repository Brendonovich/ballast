import { cloudflare } from "@cloudflare/vite-plugin";
import { artery } from "artery-workers/vite";
import { defineConfig } from "vite";

// cf builds and serves the Worker through Vite, the Cloudflare plugin and Artery's.
export default defineConfig({
  plugins: [artery(), cloudflare()],
});
