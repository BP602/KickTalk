import { resolve } from "path";
import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";
import { copyFileSync, mkdirSync, existsSync } from "fs";
import { join } from "path";
import { phosphorImports } from "./scripts/lib/phosphor-imports.mjs";

// Custom plugin to copy telemetry files
const copyTelemetryPlugin = () => ({
  name: 'copy-telemetry',
  writeBundle() {
    const srcTelemetry = resolve('src/telemetry');
    const outTelemetry = resolve('out/telemetry');
    
    // Create telemetry directory in output
    if (!existsSync(outTelemetry)) {
      mkdirSync(outTelemetry, { recursive: true });
    }
    
    // Copy telemetry files (including Phase 4 files)
    const files = [
      'index.js', 
      'metrics.js', 
      'tracing.js', 
      'instrumentation.js', 
      'prometheus-server.js', 
      'slo-monitoring.js',
      'error-monitoring.js',
      'retry-utils.js', 
      'consent.js',
      'performance-sampler.js',
      'gpu-source.js',
      'metric-reader.js',
      'user-analytics.js',
      'performance-budget.js'
    ];
    files.forEach(file => {
      const src = join(srcTelemetry, file);
      const dest = join(outTelemetry, file);
      if (existsSync(src)) {
        try {
          copyFileSync(src, dest);
          console.log(`[Telemetry]: Copied ${file} to build output`);
        } catch (error) {
          console.warn(`[Telemetry]: Failed to copy ${file}:`, error.message);
        }
      }
    });
  }
});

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
    plugins: [phosphorImports(), react()],
  },
});
