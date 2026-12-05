// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const fs = require("fs");

const { defineConfig } = require("cypress");
const { nxE2EPreset } = require("@nx/cypress/plugins/cypress-preset");
const path = require("path");
const { registerCypressPreprocessor } = require("../../cypress.preprocessor");

const e2ePreset = nxE2EPreset(__filename, {
  cypressDir: "src"
});
const tsConfig = path.join(__dirname, "tsconfig.e2e.json");

module.exports = defineConfig({
  chromeWebSecurity: false,
  downloadsFolder: "../../dist/cypress/apps/widget-e2e/downloads",
  experimentalSourceRewriting: true,
  modifyObstructiveCode: false,
  pageLoadTimeout: 300000,
  requestTimeout: 60000,
  responseTimeout: 300000,
  screenshotOnRunFailure: true,
  screenshotsFolder: "../../dist/cypress/apps/widget-e2e/screenshots",
  video: true,
  videosFolder: "../../dist/cypress/apps/widget-e2e/videos",
  viewportHeight: 1080,
  viewportWidth: 1920,
  e2e: {
    ...e2ePreset,
    fixturesFolder: "src/fixtures",
    async setupNodeEvents(on, config) {
      registerCypressPreprocessor(on, tsConfig);
      await e2ePreset.setupNodeEvents(on, config);
      if (process.env.RAI_WIDGET_E2E_HOSTS) {
        config.env.hosts = JSON.parse(process.env.RAI_WIDGET_E2E_HOSTS);
      }
      on("task", {
        log(message) {
          if (
            message === "RAI_E2E_TESTS_STARTED" &&
            process.env.RAI_WIDGET_E2E_STARTED_FILE
          ) {
            // Persist before acknowledging the hook; nested processes can lose logs.
            fs.appendFileSync(process.env.RAI_WIDGET_E2E_STARTED_FILE, "", {
              mode: 0o600
            });
          }
          console.log(message);
          return null;
        }
      });
      if (
        typeof config.supportFile === "string" &&
        path.resolve(config.supportFile) ===
          path.join(__dirname, "src", "support", "index.ts")
      ) {
        console.log("RAI_E2E_STARTUP_GUARD_READY");
      }
      return config;
    },
    specPattern: "src/integration/**/*.spec.{js,jsx,ts,tsx}",
    supportFile: "src/support/index.ts",
    testIsolation: false
  }
});
