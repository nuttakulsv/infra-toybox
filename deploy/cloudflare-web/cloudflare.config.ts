import { defineConfig, defineWorker } from "cf/config";

// The default edition on Cloudflare: the static export (out/) served as Workers static assets. No code
// runs and there is no database. `npm run deploy:web` builds and uploads it; the fullstack edition is
// the Worker in ../../cloudflare.config.ts.
export default defineConfig({
  worker: defineWorker({
    name: "infra-toybox",
    compatibilityDate: "2026-12-18",
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "404-page",
    },
  }),
});
