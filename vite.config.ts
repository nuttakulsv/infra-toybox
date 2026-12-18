import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  resolve: {
    // Workers get the Hyperdrive version of the database module; Docker/k8s keep the pg Pool one
    alias: [{ find: /^@\/lib\/db$/, replacement: fileURLToPath(new URL("./src/lib/db.workers.ts", import.meta.url)) }],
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
