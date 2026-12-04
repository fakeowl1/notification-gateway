// TypeScript 7 removed the config parser Stryker uses for sandbox rewriting.
// In-place mode skips that rewrite and Stryker restores source files after the run.
export default {
  mutate: ["src/**/*.ts", "!src/**/*.test.ts"],
  testRunner: "vitest",
  vitest: {
    configFile: "vitest.mutation.config.ts",
    related: true,
  },
  reporters: ["clear-text", "progress", "html", "json"],
  htmlReporter: {
    fileName: "reports/mutation/mutation.html",
  },
  jsonReporter: {
    fileName: "reports/mutation/mutation.json",
  },
  concurrency: 4,
  inPlace: true,
};
