import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { cityAtlasPlugin } from "./vite-plugin-city-atlas";
import { gzipSync } from "node:zlib";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import sharp from "sharp";

const heroWidths = [480, 720, 1280];

export default defineConfig(({ mode, command }) => ({
  define: {
    __HERO_SRCSET__: JSON.stringify(
      command === "build"
        ? heroWidths.map((w) => `/clues-${w}.webp ${w}w`).join(", ")
        : "",
    ),
  },
  plugins: [
    react(),
    cityAtlasPlugin(),
    {
      name: "gzip-static-assets",
      apply: "build",
      enforce: "post",
      // Vite rewrites lazy-import preload links late in generateBundle. Compress
      // the final output bytes, not the intermediate chunks with placeholders.
      async writeBundle(options, bundle) {
        const dir = resolve(options.dir ?? "dist");
        // The decorative illustration, never a user's photo. No work on request.
        for (const width of heroWidths) {
          await sharp(resolve("public/clues.webp"))
            .resize(width)
            .webp({ quality: 86 })
            .toFile(resolve(dir, `clues-${width}.webp`));
        }
        for (const item of Object.values(bundle)) {
          if (!/^assets\/[^/]+\.(js|css|json)$/.test(item.fileName)) continue;
          const path = resolve(options.dir ?? "dist", item.fileName);
          await writeFile(
            path + ".gz",
            gzipSync(await readFile(path), { level: 9 }),
          );
        }
      },
    },
  ],
  server: {
    fs: {
      deny: [
        ".env",
        ".env.*",
        "**/.git/**",
        "**/data/*.sqlite*",
        "**/*.key",
        "**/*.pem",
        "**/*.crt",
      ],
    },
    proxy: {
      "/api":
        "http://127.0.0.1:" +
        (loadEnv(mode, process.cwd(), "PORT").PORT || 4178),
    },
  },
}));
