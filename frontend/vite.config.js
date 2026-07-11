import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Dev: proxy API calls to the Express backend so there is no CORS setup.
// Prod: `npm run build` outputs to dist/, which the backend serves statically.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/chat": "http://localhost:3000",
      "/health": "http://localhost:3000",
    },
  },
});
