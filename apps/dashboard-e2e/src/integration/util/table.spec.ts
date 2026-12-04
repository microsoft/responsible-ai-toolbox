// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { assertRowSelected, selectRow } from "@responsible-ai/e2e";

describe("Table helpers", () => {
  [
    { otherValue: "84", value: "4" },
    { otherValue: "4x0 a", value: "4.0 [a]" }
  ].forEach(({ otherValue, value }) => {
    describe(`matching ${value}`, () => {
      beforeEach(() => {
        cy.intercept("GET", "/table-helper-test", {
          body: "<!DOCTYPE html><html><head></head><body></body></html>",
          headers: { "content-type": "text/html" }
        });
        cy.visit("/table-helper-test");
        cy.document().then((document) => {
          document.body.innerHTML = `
            <div id="table">
              <div data-automationid="ColumnsHeaderColumn" data-item-key="index">
                <span>Index</span>
              </div>
              <div id="otherRow" data-automationid="DetailsRow" aria-selected="false">
                <div data-automation-key="index"><span>${otherValue}</span></div>
              </div>
              <div id="targetRow" data-automationid="DetailsRow" aria-selected="false">
                <div data-automation-key="index"><span>${value}</span></div>
              </div>
            </div>`;
          document
            .querySelectorAll("[data-automationid='DetailsRow']")
            .forEach((row) => {
              row.addEventListener("click", () => {
                row.setAttribute("aria-selected", "true");
              });
            });
        });
      });

      it("selects the exact cell instead of a partial match", () => {
        selectRow("Index", value, "#table");
        cy.get("#targetRow").should("have.attr", "aria-selected", "true");
        cy.get("#otherRow").should("have.attr", "aria-selected", "false");
      });

      it("asserts selection on the exact cell", () => {
        cy.get("#targetRow").invoke("attr", "aria-selected", "true");
        assertRowSelected("Index", value, "#table");
      });
    });
  });
});
