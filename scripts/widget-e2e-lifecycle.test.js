// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough, Transform, Writable } = require("node:stream");
const { test } = require("node:test");
const vm = require("node:vm");

function setupCli(t, watch, runWidgetE2E = t.mock.fn(), directory = __dirname) {
  const source = fs.readFileSync(path.join(__dirname, "e2e-widget.js"), "utf8");
  const withoutMain = source.replace("\nmain();", "\n");
  assert.notEqual(withoutMain, source);
  const handlers = new Map();
  const exits = [];
  const spawnSync = t.mock.fn(() => ({ status: 0 }));
  const cliProcess = {
    env: {},
    exit: (code = 0) => exits.push(code),
    on: (event, listener) => handlers.set(event, listener),
    stdin: { resume: t.mock.fn() }
  };
  const modules = new Map([
    ["./run-widget-e2e", { runWidgetE2E }],
    ["child_process", { spawnSync }],
    ["commander", { opts: () => ({ watch }) }],
    ["fs", fs],
    ["lodash", {}],
    ["path", path],
    ["process", cliProcess]
  ]);
  const cliRequire = (name) => modules.get(name);
  cliRequire.resolve = String;
  const context = {
    __dirname: directory,
    console,
    process: cliProcess,
    require: cliRequire
  };
  vm.runInNewContext(withoutMain, context);
  return {
    e2e: context.e2e,
    exits,
    handlers,
    spawnSync,
    writeCypressSettings: context.writeCypressSettings
  };
}

function setupRuntime(t, { checkpointRemoved = false, root = false } = {}) {
  class LocalTransform extends Transform {}
  const output = [];
  const acknowledgements = [];
  const errors = [];
  const exits = [];
  let exited;
  let observeChild;
  const forkedTask = Object.assign(new EventEmitter(), {
    spawnargs: [process.execPath, path.join(__dirname, "run-executor.js")]
  });
  const childProcess = {
    fork() {
      observeChild({ process: forkedTask });
      return forkedTask;
    }
  };
  const nativeExit = new Promise((resolve) => {
    exited = resolve;
  });
  const sink = new Writable({
    write(chunk, encoding, callback) {
      setImmediate(() => {
        output.push(chunk.toString());
        callback();
      });
    }
  });
  const runtime = Object.assign(new EventEmitter(), {
    argv: [
      process.execPath,
      path.join(__dirname, root ? "nx.js" : "run-executor.js")
    ],
    env: {
      RAI_WIDGET_E2E_DRAIN_FILE: root
        ? undefined
        : path.join(__dirname, "owned", "nonce.drained"),
      RAI_WIDGET_E2E_STARTED_FILE: path.join(__dirname, "owned", "started")
    },
    execArgv: [],
    exit(code) {
      runtime.emit("exit", code);
      exits.push({
        acknowledged: acknowledgements.length,
        code: runtime.exitCode ?? code,
        output: output.join(""),
        queued: sink.writableLength
      });
      exited();
    },
    stderr: sink,
    stdout: sink
  });
  t.after(() => {
    if (exits.length === 0) {
      runtime.exit(74);
    }
  });
  const modules = new Map([
    ["child_process", childProcess],
    [
      "diagnostics_channel",
      {
        subscribe(name, listener) {
          observeChild = listener;
        }
      }
    ],
    [
      "fs",
      {
        appendFileSync() {
          if (checkpointRemoved) {
            throw Object.assign(new Error("Guard directory removed"), {
              code: "ENOENT"
            });
          }
        },
        existsSync: () => false,
        writeFileSync(file) {
          acknowledgements.push(file);
        }
      }
    ],
    ["stream", { Transform: LocalTransform }]
  ]);
  const filename = path.join(__dirname, "flush-widget-e2e-output.js");
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    __filename: filename,
    clearTimeout,
    console: { error: (...args) => errors.push(args) },
    process: runtime,
    queueMicrotask,
    require: (name) => modules.get(name) || require(name),
    setTimeout
  });
  return {
    errors,
    exits,
    fork: () =>
      childProcess.fork(path.join(__dirname, "run-executor.js"), [], {}),
    nativeExit,
    observe: (child) => observeChild({ process: child }),
    runtime
  };
}

test("headless signals preserve interruption exits and watch behavior", (t) => {
  for (const watch of [false, true]) {
    const { exits, handlers } = setupCli(t, watch);
    for (const [signal, code] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
      ["SIGHUP", 129],
      ["SIGBREAK", 149]
    ]) {
      const expected = signal === "SIGINT" || !watch;
      assert.equal(handlers.has(signal), expected, signal);
      if (expected) {
        handlers.get(signal)();
        assert.equal(exits.at(-1), watch ? 0 : code);
      }
    }
  }
});

test("headless CLI pins its own notebook hosts without changing watch mode", async (t) => {
  const hosts = [{ file: "notebook.py", host: "http://localhost:5000" }];
  for (const watch of [false, true]) {
    const runner = t.mock.fn();
    const { e2e, spawnSync } = setupCli(t, watch, runner);
    await e2e(watch, undefined, undefined, undefined, hosts);
    const env = watch
      ? spawnSync.mock.calls[0].arguments[2].env
      : runner.mock.calls[0].arguments[1].env;
    assert.equal(
      env.RAI_WIDGET_E2E_HOSTS,
      watch ? undefined : JSON.stringify({ "notebook.py": hosts[0].host })
    );
    assert.equal(runner.mock.callCount(), watch ? 0 : 1);
  }
});

test("settings stay readable during atomic replacement and failed rename cleanup", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rai-e2e-settings-"));
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }));
  const target = path.join(directory, "apps", "widget-e2e", "cypress.env.json");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, '{"hosts":{}}');
  const original = Object.getOwnPropertyDescriptor(fs, "writeFileSync");
  t.mock.method(fs, "writeFileSync", (...args) => {
    if (args[0] === target) {
      Reflect.apply(original.value, fs, [target, ""]);
    }
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(target, "utf8")));
    return Reflect.apply(original.value, fs, args);
  });
  const { writeCypressSettings } = setupCli(
    t,
    false,
    undefined,
    path.join(directory, "scripts")
  );
  const hosts = [{ file: "notebook.py", host: "http://localhost:5000" }];
  writeCypressSettings(hosts);
  const expected = JSON.stringify({ hosts: { "notebook.py": hosts[0].host } });
  assert.equal(fs.readFileSync(target, "utf8"), expected);
  const failure = new Error("rename failed");
  t.mock.method(fs, "renameSync", () => {
    throw failure;
  });
  assert.throws(() => writeCypressSettings([]), failure);
  assert.equal(fs.readFileSync(target, "utf8"), expected);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ["cypress.env.json"]);
});

test("drains launcher diagnostics after task IPC before Cypress spawns", async (t) => {
  const { runtime, exits, nativeExit } = setupRuntime(t);
  runtime.emit("message", {
    targetDescription: { project: "widget-e2e", target: "e2e" }
  });
  runtime.stdout.write("Cypress verification timed out\n");
  runtime.stderr.write("Xvfb startup diagnostics\n");
  runtime.exit(1);
  assert.deepEqual(exits, []);
  await nativeExit;
  assert.deepEqual(exits, [
    {
      acknowledged: 1,
      code: 1,
      output: "Cypress verification timed out\nXvfb startup diagnostics\n",
      queued: 0
    }
  ]);
});

test("a removed checkpoint does not abort raw-signal launcher cleanup", async (t) => {
  const { runtime, exits, errors, nativeExit, observe } = setupRuntime(t, {
    checkpointRemoved: true
  });
  const browser = Object.assign(new EventEmitter(), {
    spawnargs: ["Cypress", "--run-project"],
    stderr: new PassThrough(),
    stdout: new PassThrough()
  });
  browser.stdout.resume();
  browser.stderr.resume();
  observe(browser);
  browser.emit("spawn");
  const cleanup = new Promise((resolve) => {
    browser.once("exit", () => setImmediate(resolve));
  });
  assert.doesNotThrow(() => browser.emit("exit", undefined, "SIGTERM"));
  await cleanup;
  browser.stdout.end();
  browser.stderr.end();
  browser.emit("close", undefined, "SIGTERM");
  runtime.exit(1);
  await nativeExit;
  assert.equal(exits[0].code, 143);
  assert.equal(exits[0].acknowledged, 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0][1].code, "ENOENT");
});

test("preserves received diagnostics when executor acknowledgement is missing", async (t) => {
  const { runtime, exits, nativeExit, fork } = setupRuntime(t, { root: true });
  const child = fork();
  child.emit("spawn");
  child.emit("exit", 1, undefined);
  child.emit("close", 1, undefined);
  runtime.stdout.write("Already-received stdout diagnostic\n");
  runtime.stderr.write("Already-received stderr diagnostic\n");
  runtime.exit(1);
  assert.deepEqual(exits, []);
  await nativeExit;
  assert.deepEqual(exits, [
    {
      acknowledged: 0,
      code: 74,
      output:
        "Already-received stdout diagnostic\nAlready-received stderr diagnostic\n",
      queued: 0
    }
  ]);
});
