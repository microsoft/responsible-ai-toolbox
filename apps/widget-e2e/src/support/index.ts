// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// Import commands.js using ES2015 syntax:
import "./commands";

// Keep browser-startup retries from rerunning suite hooks or assertions.
before(() => {
  cy.task("log", "RAI_E2E_TESTS_STARTED");
});
