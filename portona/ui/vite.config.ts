import tailwindcss from "@tailwindcss/vite"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

// The admin page's browser bundle: an Effect UI app with no server rendering.
// It builds into public/admin-ui, which `cf build` ships as static assets.
// They hold engine code only, never data: the Worker serves the page that
// loads them, and every API call, only after its Access check.
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "/admin-ui/",
  plugins: [tailwindcss()],
  build: {
    outDir: fileURLToPath(new URL("../public/admin-ui", import.meta.url)),
    emptyOutDir: true,
    // No source maps: the bundle is public anyway, but keep it small.
    sourcemap: false,
    rollupOptions: {
      input: fileURLToPath(new URL("main.ts", import.meta.url)),
      output: {
        entryFileNames: "app.js",
        chunkFileNames: "[name]-[hash].js",
        assetFileNames: (asset) =>
          asset.names.some((n) => n.endsWith(".css")) ? "app.css" : "[name]-[hash][extname]",
      },
    },
  },
})
