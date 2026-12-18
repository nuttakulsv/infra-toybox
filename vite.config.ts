import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  resolve: {
    // Workers get their own versions of these (Hyperdrive, the Rate Limiting binding); Docker/k8s keep the Node ones
    alias: [{ find: /^@\/lib\/(db|shared-limit)$/, replacement: fileURLToPath(new URL("./src/lib/", import.meta.url)) + "$1.workers.ts" }],
  },
  plugins: [
    vinext(),
    cloudflare({
      viteEnvironment: {
        name: "rsc",
        childEnvironments: ["ssr"],
      },
    }),
  ],
});
