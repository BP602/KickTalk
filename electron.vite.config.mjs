import { resolve } from "path";
import { defineConfig } from "electron-vite";
import { normalizePath } from "vite";
import react from "@vitejs/plugin-react";
import { copyFileSync, mkdirSync, existsSync, rmSync } from "fs";
import { stopOrphanedSass } from "./scripts/lib/orphaned-sass.mjs";
import { phosphorImports } from "./scripts/lib/phosphor-imports.mjs";

stopOrphanedSass(resolve("node_modules"));

// A plain build leaves no freshness manifest, so e2e falls back to file times. build-local sets KT_BUILD_LOCAL and keeps
// the manifest it writes. The path is inlined so this config does not import the freshness module.
if (!process.env.KT_BUILD_LOCAL) rmSync(resolve(".scratch/build/manifest.json"), { force: true });

// Telemetry files copied next to the bundles, including Phase 4 files. Missing ones are skipped.
const TELEMETRY_FILES = [
  "index.js",
  "metrics.js",
  "tracing.js",
  "instrumentation.js",
  "prometheus-server.js",
  "slo-monitoring.js",
  "error-monitoring.js",
  "retry-utils.js",
  "consent.js",
  "performance-sampler.js",
  "gpu-source.js",
  "metric-reader.js",
  "user-analytics.js",
  "performance-budget.js",
];

// Custom plugin to copy telemetry files. `copies` lets build-local find the sources and the output folder.
const copyTelemetryPlugin = () => {
  const copies = TELEMETRY_FILES.map(file => ({
    file,
    from: resolve("src/telemetry", file),
    to: resolve("out/telemetry", file),
  }));
  return {
    name: 'copy-telemetry',
    copies,
    writeBundle() {
      // Create telemetry directory in output
      if (!existsSync(resolve("out/telemetry"))) {
        mkdirSync(resolve("out/telemetry"), { recursive: true });
      }
      copies.forEach(({ file, from, to }) => {
        if (existsSync(from)) {
          try {
            copyFileSync(from, to);
            console.log(`[Telemetry]: Copied ${file} to build output`);
          } catch (error) {
            console.warn(`[Telemetry]: Failed to copy ${file}:`, error.message);
          }
        }
      });
    }
  };
};

// Transforms the HTML pages one after another, in the order `input` lists them. Vite links a page's stylesheets using a
// cache shared by all pages and filled in the order they finish, so without this the same source can give index.html two
// different stylesheet orders.
const htmlInOrderPlugins = () => {
  const turns = new Map();
  return [
    {
      name: "html-in-order",
      apply: "build",
      enforce: "pre",
      buildStart({ input }) {
        turns.clear();
        let previous = Promise.resolve();
        for (const file of Object.values(input)) {
          let finish;
          const finished = new Promise((done) => { finish = done; });
          turns.set(normalizePath(file), { previous, finish });
          previous = finished;
        }
      },
      async transform(_code, id) {
        await turns.get(id)?.previous;
        return null;
      },
    },
    {
      name: "html-in-order:finished",
      apply: "build",
      enforce: "post",
      transform(_code, id) {
        turns.get(id)?.finish();
        return null;
      },
    },
  ];
};

export default defineConfig({
  main: {
    build: {
      externalizeDeps: {
        exclude: [
          "electron-store",
          "electron-util",
          "electron-updater",
          "electron-log",
          "dotenv"
        ]
      }
    },
    plugins: [copyTelemetryPlugin()],
  },
  preload: {
    build: {
      rollupOptions: {
        input: {
          index: resolve("src/preload/index.js"),
          dialog: resolve("src/preload/dialog.js"),
        },
        output: { entryFileNames: "[name].js" },
      },
      externalizeDeps: {
        exclude: [
          "electron-store",
          "electron-util",
          "electron-updater",
          "electron-log",
          "dotenv"
        ]
      }
    },
  },
  renderer: {
    // Not in node_modules, which worktrees share: a dev server there would replace the files another one is serving.
    cacheDir: resolve(".scratch/vite"),
    build: {
      sourcemap: true,
      rollupOptions: {
        input: {
          index: resolve("src/renderer/index.html"),
          userDialog: resolve("src/renderer/user.html"),
          authDialog: resolve("src/renderer/auth.html"),
          chattersDialog: resolve("src/renderer/chatters.html"),
          searchDialog: resolve("src/renderer/search.html"),
          settings: resolve("src/renderer/settings.html"),
          replyThread: resolve("src/renderer/replyThread.html"),
        },
      },
    },
    resolve: {
      alias: {
        "@renderer": resolve("src/renderer/src"),
        "@components": resolve("src/renderer/src/components"),
        "@assets": resolve("src/renderer/src/assets"),
        "@utils": resolve("utils"),
      },
    },
    css: {
      preprocessorOptions: {
        // Carbon's SCSS triggers Sass mixed-decls deprecations we cannot fix; our own files still warn.
        scss: { quietDeps: true },
      },
    },
    // Icons are split for builds only: a dev server prepares the package once, but single icons as it finds them, and then
    // reloads the page.
    plugins: [htmlInOrderPlugins(), { ...phosphorImports(), apply: "build" }, react()],
  },
});
