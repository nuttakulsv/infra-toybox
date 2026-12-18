import { bindings, defineConfig, defineWorker } from "cf/config";

export default defineConfig({
  worker: defineWorker({
    name: "infra-toybox-fullstack",
    entrypoint: "vinext/server/fetch-handler",
    compatibilityDate: "2026-12-18",
    compatibilityFlags: ["nodejs_compat"], // pg needs Node built-ins
    assets: {
      htmlHandling: "none",
      notFoundHandling: "none",
      runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*"],
    },
    env: {
      ASSETS: bindings.assets(),
      // Postgres through Hyperdrive: pooled near the database, TLS verified against the RDS root CA.
      // Its login is infra_toybox_app (db/app-role.sql), not the admin user.
      HYPERDRIVE: bindings.hyperdrive({ id: "a649d12e70374da0b5c3f8c2dcfc8055" }),
      // the client address comes from CF-Connecting-IP, which Cloudflare sets and clients can't fake
      TRUST_PROXY: bindings.text("cloudflare"),
      // 10 saves a minute per client (IPv6 counted per /64), shared by every isolate in a location
      SHARE_LIMIT: bindings.rateLimit({ namespace: "1001", simple: { limit: 10, period: 60 } }),
    },
  }),
});
