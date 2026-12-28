import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
  root: "apps/web",
  plugins: [react()],
  resolve: { preserveSymlinks: true },
  build: {
    outDir: "../../dist",
    emptyOutDir: true,
    // 画面の更新で変わらないReact本体は別ファイルにする
    rollupOptions: { output: { manualChunks: { react: ["react", "react-dom", "react-dom/client"] } } },
  },
  server: { host: "127.0.0.1", proxy: { "/api": "http://127.0.0.1:8787", "/research/v1": "http://127.0.0.1:8792" } },
});
