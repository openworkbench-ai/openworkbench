import path from "node:path"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    proxy: {
      "/.well-known": { target: "http://localhost:8787", changeOrigin: false },
      "/api": {
        target: "http://localhost:8787",
        changeOrigin: false,
      },
    },
  },
})
