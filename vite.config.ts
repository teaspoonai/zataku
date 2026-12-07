import { defineConfig } from "vite";
import { zataku } from "./server/vite-plugin";

const PORT = Number(process.env.PORT) || 5273;

export default defineConfig({
  server: { port: PORT, strictPort: true },
  preview: { port: PORT, strictPort: true },
  plugins: [zataku({ sandboxPort: PORT + 1, demo: true, bridge: true })],
});
