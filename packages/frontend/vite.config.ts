import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { networkConfig } from "../backend/src/network";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, fileURLToPath(new URL("../backend/", import.meta.url)), "");
  const network = networkConfig(env);
  return {
    plugins: [react(), tailwindcss()],
    server: {
      host: "127.0.0.1",
      port: 6173,
      strictPort: true,
      proxy: {
        "/api": {
          target: `http://${network.address}:${env.PORT || "6001"}`,
          changeOrigin: false,
        },
      },
    },
  };
});
