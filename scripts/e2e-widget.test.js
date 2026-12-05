// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { test } = require("node:test");
const timers = require("node:timers/promises");
const vm = require("node:vm");

const { observeHandledSignals } = require("./observe-widget-e2e-signals");
const { runWidgetE2E } = require("./run-widget-e2e");

function captureOutput() {
  const outputs = { stderr: [], stdout: [] };
  const streams = { stderr: new PassThrough(), stdout: new PassThrough() };
  for (const name of ["stdout", "stderr"]) {
    streams[name].on("data", (chunk) => outputs[name].push(chunk.toString()));
  }
  return { outputs, streams };
}

function setupNxFixture(t, executorSource = "process.exit(0);") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rai-e2e-executor-"));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const executor = path.join(directory, "run-executor.js");
  fs.writeFileSync(executor, executorSource);
  return { entry: path.join(directory, "nx.js"), executor };
}

test("pinned hosts override changing shared Cypress settings only when supplied", async (t) => {
  const file = path.join(
    __dirname,
    "..",
    "apps",
    "widget-e2e",
    "cypress.config.js"
  );
  const pinned = { "notebook.py": "http://localhost:5000" };
  const modules = new Map([
    ["fs", fs],
    ["path", path],
    ["cypress", { defineConfig: (config) => config }],
    [
      "@nx/cypress/plugins/cypress-preset",
      { nxE2EPreset: () => ({ setupNodeEvents: async () => undefined }) }
    ],
    ["../../cypress.preprocessor", { registerCypressPreprocessor: t.mock.fn() }]
  ]);
  for (const override of [undefined, JSON.stringify(pinned)]) {
    const loaded = { exports: {} };
    vm.runInNewContext(fs.readFileSync(file, "utf8"), {
      __dirname: path.dirname(file),
      __filename: file,
      console,
      module: loaded,
      process: { env: { RAI_WIDGET_E2E_HOSTS: override } },
      require: (name) => modules.get(name)
    });
    for (const port of [5001, 5002]) {
      const disk = { "notebook.py": `http://localhost:${port}` };
      const config = await loaded.exports.e2e.setupNodeEvents(t.mock.fn(), {
        env: { hosts: disk },
        supportFile: false
      });
      assert.deepEqual({ ...config.env.hosts }, override ? pinned : disk);
    }
  }
});

test("drains normal child exits but leaves interruptions immediate", async (t) => {
  const { entry, executor } = setupNxFixture(t);
  for (const piped of [false, true]) {
    for (const code of [0, 1, 130]) {
      const { outputs, streams } = captureOutput();
      const source = `
      require("node:child_process").fork(${JSON.stringify(executor)}, [], {
        stdio: "ignore"
      }).once("exit", () => {
      const { Readable, Transform, Writable } = require("node:stream");
      for (const name of ["stdout", "stderr"]) {
        if (${piped}) {
          const chunks = Array(4).fill(name.repeat(1 << 16));
          chunks.push(" complete\\n");
          Readable.from(chunks).pipe(new Transform({
            highWaterMark: 1,
            transform(chunk, _encoding, callback) {
              setImmediate(() => callback(undefined, chunk));
            }
          })).pipe(process[name], { end: false });
        } else {
        const destination = process[name];
        Object.defineProperty(process, name, {
          value: new Writable({
            write(chunk, encoding, callback) {
              setImmediate(() => destination.write(chunk, encoding, callback));
            }
          })
        });

        process[name].write(name.repeat(1 << 18) + " complete\\n");
        }
      }
      process.exit(${code});
      });
    `;
      fs.writeFileSync(entry, source);
      const result = runWidgetE2E([entry], {}, streams);
      if (code === 0) {
        await result;
      } else {
        await assert.rejects(result, new RegExp(`exit ${code}, signal none`));
      }
      for (const name of ["stdout", "stderr"]) {
        if (code === 130) {
          assert.ok(!outputs[name].join("").includes(" complete\n"));
        } else {
          assert.ok(
            outputs[name]
              .join("")
              .endsWith(`${name.repeat(1 << 18)} complete\n`)
          );
        }
      }
    }
  }
});

test("an undrainable child pipe exits with a non-retryable I/O failure", (t) => {
  const source = fs.readFileSync(
    path.join(__dirname, "flush-widget-e2e-output.js"),
    "utf8"
  );
  const exits = [];
  let expire;
  const cliProcess = Object.assign(new EventEmitter(), {
    argv: [],
    execArgv: [],
    exit: (code) => exits.push(code),
    stderr: new PassThrough(),
    stdout: new PassThrough()
  });
  vm.runInNewContext(source, {
    __filename: path.join(__dirname, "flush-widget-e2e-output.js"),
    clearTimeout: t.mock.fn(),
    process: cliProcess,
    queueMicrotask,
    require: (name) =>
      name === "diagnostics_channel"
        ? { subscribe: t.mock.fn() }
        : require(name),
    setTimeout: (callback) => {
      expire = callback;
    }
  });
  cliProcess.stdout.emit("pipe", new PassThrough());
  cliProcess.exit(0);
  assert.deepEqual(exits, []);
  expire();
  assert.deepEqual(exits, [74]);
});

test("signal observation preserves handlers and unhandled defaults", async () => {
  const target = new EventEmitter();
  const received = [];
  let handled = 0;
  const handler = () => handled++;
  target.on("SIGTERM", handler);
  const stop = observeHandledSignals(target, (signal) => received.push(signal));
  assert.equal(target.listenerCount("SIGINT"), 0);
  target.emit("SIGTERM");
  assert.equal(handled, 1);
  target.removeListener("SIGTERM", handler);
  assert.equal(target.listenerCount("SIGTERM"), 0);
  target.once("SIGINT", handler);
  target.emit("SIGINT");
  assert.equal(handled, 2);
  assert.equal(target.listenerCount("SIGINT"), 0);
  target.on("SIGTERM", handler);
  target.removeAllListeners("SIGTERM");
  assert.equal(target.listenerCount("SIGTERM"), 0);
  target.on("SIGTERM", handler);
  target.emit("SIGTERM");
  assert.deepEqual(received, ["SIGTERM", "SIGINT", "SIGTERM"]);
  target.prependOnceListener("SIGHUP", () =>
    assert.equal(received.at(-1), "SIGHUP")
  );
  await Promise.resolve();
  target.emit("SIGHUP");
  target.on("SIGUSR1", handler);
  target.emit("SIGUSR1");
  assert.equal(received.length, 4);
  stop();
  await Promise.resolve();
  assert.deepEqual(target.listeners("SIGTERM"), [handler]);
  assert.equal(target.listenerCount("newListener"), 0);
  assert.equal(target.listenerCount("removeListener"), 0);
});

test("never retries a fatal child that loses a queued test-start marker", async (t) => {
  t.mock.method(timers, "setTimeout", () => Promise.resolve());
  const { entry, executor } = setupNxFixture(t);
  const { outputs, streams } = captureOutput();
  fs.writeFileSync(
    entry,
    `
    require("node:child_process").fork(${JSON.stringify(executor)}, [], {
      stdio: "ignore"
    }).once("exit", () => {
      console.log("RAI_E2E_STARTUP_GUARD_READY");
      const destination = process.stdout;
      const { Writable } = require("node:stream");
      Object.defineProperty(process, "stdout", { value: new Writable({
        write(chunk, encoding, callback) {
          setImmediate(() => destination.write(chunk, encoding, callback));
        }
      }) });
      process.stdout.write("RAI_E2E_TESTS_STARTED\\n");
      console.error("Cypress failed to make a connection to the Chrome DevTools Protocol");
      console.error("Error: connect ECONNREFUSED 127.0.0.1:59885\\n    at simulatedHook");
      throw new Error("fatal after hooks began");
    });
  `
  );
  await assert.rejects(
    runWidgetE2E([entry], {}, streams),
    /exit 74, signal none/
  );
  assert.equal(
    outputs.stdout.join("").split("RAI_E2E_STARTUP_GUARD_READY").length,
    2
  );
});

test("preserves executor signals and normalized signal exits through Nx failure", async (t) => {
  t.mock.method(timers, "setTimeout", () => Promise.resolve());
  const { entry, executor } = setupNxFixture(
    t,
    `
    process.on("message", () => process.exit(143));
    process.on("disconnect", () => process.exit(0));
    process.send("ready");
  `
  );
  for (const signal of [false, true]) {
    const { outputs, streams } = captureOutput();
    fs.writeFileSync(
      entry,
      `
      console.log("RAI_E2E_STARTUP_GUARD_READY");
      console.error("Cypress failed to make a connection to the Chrome DevTools Protocol");
      console.error("Error: connect ECONNREFUSED 127.0.0.1:59885\\n    at startup");
      const child = require("node:child_process").fork(${JSON.stringify(
        executor
      )});
      child.once("message", () => {
        if (${signal}) child.kill("SIGTERM");
        else child.send("exit");
      });
      child.once("exit", () => process.exit(1));
    `
    );
    await assert.rejects(
      runWidgetE2E([entry], {}, streams),
      /exit 143, signal none/
    );
    assert.equal(
      outputs.stdout.join("").split("RAI_E2E_STARTUP_GUARD_READY").length,
      2
    );
  }
});

test("pre-task exits never execute the following statement", async () => {
  for (const code of [0, 1]) {
    const { outputs, streams } = captureOutput();
    const result = runWidgetE2E(
      ["-e", `process.exit(${code}); console.log("unexpected fallthrough");`],
      {},
      streams
    );
    if (code === 0) {
      await result;
    } else {
      await assert.rejects(result, /exit 1, signal none/);
    }
    assert.ok(!outputs.stdout.join("").includes("unexpected fallthrough"));
  }
});
