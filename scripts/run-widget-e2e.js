// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const childProcess = require("child_process");
const { Console } = require("console");
const fs = require("fs");
const os = require("os");
const path = require("path");
const timers = require("timers/promises");
const { stripVTControlCharacters } = require("util");

function withoutPartialNxFraming(output) {
  const offset =
    Math.max(output.lastIndexOf("\n"), output.lastIndexOf("\r")) + 1;
  const line = output.slice(offset).split("\u001B", 1)[0].split("\u009B", 1)[0];
  return (
    output.slice(0, offset) + ("widget-e2e: ".startsWith(line) ? "" : line)
  );
}

function hasCompleteLoopbackLine(output, normalizedOutput) {
  let offset = 0;
  return output
    .split(/[\n\r]+/)
    .slice(0, -1)
    .some((line) => {
      offset += line.length;
      // Nx also inserts newlines inside addresses; reject IPv6 continuations.
      return (
        /connect ECONNREFUSED ::1:\d{1,5}$/.test(
          normalizedOutput.slice(Math.max(0, offset - 64), offset)
        ) && /^[\da-f]*[^\d%.:a-f]/i.test(normalizedOutput.slice(offset))
      );
    });
}

async function runWidgetE2E(args, options, streams = process) {
  const logger = new Console({
    stderr: streams.stderr,
    stdout: streams.stdout
  });
  const guardDirectory = fs.mkdtempSync(
    path.join(path.resolve(os.tmpdir()), "rai-widget-e2e-")
  );
  const startedFile = path.join(guardDirectory, "started");
  const removeGuardOnExit = () => {
    try {
      fs.rmSync(guardDirectory, { force: true, recursive: true });
    } catch (error) {
      logger.warn("Failed to remove notebook startup guard:", error);
    }
  };
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const state = {
          cdpFailure: false,
          connectionRefused: false,
          guardReady: false,
          testsStarted: false
        };
        logger.log(`Starting notebook browser tests (attempt ${attempt}/2).`);
        const { code, signal } = await new Promise((resolve, reject) => {
          const child = childProcess.spawn(
            process.execPath,
            [
              "--require",
              require.resolve("./flush-widget-e2e-output"),
              ...args
            ],
            {
              ...options,
              env: {
                ...(options.env || process.env),
                RAI_WIDGET_E2E_STARTED_FILE: startedFile
              },
              stdio: ["inherit", "pipe", "pipe"]
            }
          );
          const stopChild = () => child.kill();
          process.once("exit", stopChild);
          process.once("exit", removeGuardOnExit);
          const cleanups = [];
          let deadline;
          let exited = false;
          let settled = false;
          function finish(error, result) {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(deadline);
            if (error && !exited) {
              stopChild();
            }
            process.removeListener("exit", stopChild);
            child.removeListener("error", onError);
            child.removeListener("exit", onExit);
            child.removeListener("close", onClose);
            for (const cleanup of cleanups) {
              cleanup();
            }
            if (error) {
              reject(error);
            } else {
              resolve(result);
            }
          }
          function onError(error) {
            finish(error);
          }
          function onExit() {
            exited = true;
            // A paused forwarding pipe can prevent close from ever firing.
            deadline = setTimeout(
              () =>
                onError(
                  new Error("Timed out forwarding e2e output after exit.")
                ),
              60000
            );
          }
          const forwardingDone = Promise.all(
            [
              [child.stdout, streams.stdout],
              [child.stderr, streams.stderr]
            ]
              .filter(([source]) => Boolean(source))
              .map(
                ([source, destination]) =>
                  new Promise((forwarded, failed) => {
                    let tail = "";
                    const inspect = (chunk, ended = false) => {
                      const output = tail + chunk.toString();
                      // Nx can insert line breaks and project prefixes inside output.
                      const framedOutput = stripVTControlCharacters(output)
                        .replaceAll("widget-e2e: ", "")
                        .replaceAll("::endgroup::", " ");
                      const normalizedOutput =
                        framedOutput.replace(/[\n\r]/g, "") +
                        (ended ? " " : "");
                      // Partial Nx prefixes or ANSI escapes cannot complete IPv6 addresses.
                      const refusalOutput = ended
                        ? framedOutput
                        : withoutPartialNxFraming(framedOutput);
                      const normalizedRefusal =
                        refusalOutput.replace(/[\n\r]/g, "") +
                        (ended ? " " : "");
                      state.guardReady ||= normalizedOutput.includes(
                        "RAI_E2E_STARTUP_GUARD_READY"
                      );
                      state.testsStarted ||= normalizedOutput.includes(
                        "RAI_E2E_TESTS_STARTED"
                      );
                      state.cdpFailure ||= normalizedOutput.includes(
                        "Cypress failed to make a connection to the Chrome DevTools Protocol"
                      );
                      // A chunk can end midway through a non-loopback IPv6 address.
                      state.connectionRefused ||=
                        /connect ECONNREFUSED (?:(?:127\.0\.0\.1|\[::1]):\d+|::1:\d+(?=\s))/.test(
                          normalizedRefusal
                        ) ||
                        hasCompleteLoopbackLine(
                          refusalOutput,
                          normalizedRefusal
                        );
                      tail = output.slice(-1024);
                    };
                    const onEnd = () => {
                      inspect("", true);
                      destination.write("", undefined, (error) => {
                        if (error) {
                          failed(error);
                        } else {
                          forwarded();
                        }
                      });
                    };
                    cleanups.push(() => {
                      source.unpipe(destination);
                      source.removeListener("data", inspect);
                      source.removeListener("error", failed);
                      source.removeListener("end", onEnd);
                      source.destroy();
                    });
                    source.on("data", inspect);
                    source.once("error", failed);
                    source.once("end", onEnd);
                    source.pipe(destination, { end: false });
                  })
              )
          );
          function onClose(code, signal) {
            forwardingDone.then(
              () => finish(undefined, { code, signal }),
              onError
            );
          }
          forwardingDone.catch(onError);
          child.once("error", onError);
          child.once("exit", onExit);
          child.once("close", onClose);
        });
        if (code === 0) {
          return;
        }
        if (
          attempt === 2 ||
          code !== 1 ||
          signal ||
          !state.guardReady ||
          state.testsStarted ||
          fs.existsSync(startedFile) ||
          !state.cdpFailure ||
          !state.connectionRefused
        ) {
          throw new Error(
            `Failed to run e2e (exit ${code}, signal ${signal || "none"}).`
          );
        }
        logger.warn(
          "Chrome CDP startup failed before tests began. Retrying once in 5 seconds."
        );
        await timers.setTimeout(5000);
      } finally {
        process.removeListener("exit", removeGuardOnExit);
        fs.rmSync(startedFile, { force: true });
      }
    }
  } finally {
    fs.rmSync(guardDirectory, { force: true, recursive: true });
  }
}

module.exports = { runWidgetE2E };
