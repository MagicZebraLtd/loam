import { defineConfig, mergeConfig } from "vitest/config";

import viteConfig from "./vite.config.ts";

/**
 * One runner for the whole app, over the renderer's Vite config (Preact's JSX, the package and
 * `@client-*` aliases). jsdom by default, for the renderer's mounted screens (*.test.tsx) and its pure
 * helpers; the main process's tests (src/main/**) start with a `// @vitest-environment node` header, which
 * overrides this per file.
 */
export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      environment: "jsdom",
      include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
      // Lets Preact 11's after-paint effect cleanups finish before each file's environment is torn down.
      setupFiles: ["src/test-setup.ts"],
      // Some of these boot the real server (node-controller.real.test.ts). On tag day the suite runs on the
      // macOS and Windows runners as well, where the 5 s default has timed out under load; a timeout there
      // stops every installer from being attached.
      testTimeout: 20_000,
    },
  }),
);
