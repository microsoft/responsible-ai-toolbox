// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { PassThrough, Writable } = require("node:stream");
const { test } = require("node:test");
const timers = require("node:timers/promises");

const { runWidgetE2E } = require("./run-widget-e2e");

test("rejects spawn resource errors when Node cannot initialize stdio", async (t) => {
  const exitsBefore = process.listenerCount("exit");
  let attempt;
  t.mock.method(childProcess, "spawn", () => {
    const { child, error } = attempt;
    queueMicrotask(() => child.emit("error", error));
    return child;
  });
  for (const code of ["EMFILE", "ENFILE"]) {
    const error = Object.assign(new Error(`spawn ${code}`), { code });
    const child = Object.assign(new EventEmitter(), {
      kill: t.mock.fn()
    });
    attempt = { child, error };
    const streams = { stderr: new PassThrough(), stdout: new PassThrough() };
    t.after(() => {
      streams.stdout.destroy();
      streams.stderr.destroy();
    });
    await assert.rejects(runWidgetE2E(["nx.js"], {}, streams), error);
    assert.equal(process.listenerCount("exit"), exitsBefore);
    for (const event of ["error", "exit", "close"]) {
      assert.equal(child.listenerCount(event), 0);
    }
  }
});

test(
  "bounds a real exited child whose backpressured pipe has not closed",
  { timeout: 10000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const nativeSpawn = childProcess.spawn;
    let child;
    t.mock.method(childProcess, "spawn", () => {
      child = nativeSpawn(process.execPath, [
        "-e",
        'process.stdout.write("x".repeat(8192)); process.stdin.once("data", () => { process.stdin.once("data", () => process.stdout.write("z".repeat(8192), () => process.exit(0))); process.stdout.write("y".repeat(8192)); });'
      ]);
      return child;
    });
    let blockOutput = false;
    const streams = {
      stderr: new PassThrough(),
      stdout: new Writable({
        highWaterMark: 1,
        write(_chunk, _encoding, callback) {
          if (!blockOutput) {
            callback();
          }
        }
      })
    };
    streams.stderr.resume();
    const finished = assert.rejects(
      runWidgetE2E(["nx.js"], {}, streams),
      /Timed out forwarding e2e output/
    );
    t.after(() => {
      finished.catch(() => undefined);
      try {
        if (child.listenerCount("error")) {
          child.emit("error", new Error("Fixture cleanup"));
        }
      } finally {
        child.kill();
        child.stdout.destroy();
        child.stderr.destroy();
        streams.stdout.destroy();
        streams.stderr.destroy();
      }
    });
    blockOutput = true;
    child.stdout.once("data", () => child.stdin.write("continue"));
    let closed = false;
    const close = new Promise((resolve) => {
      child.once("close", () => {
        closed = true;
        resolve();
      });
    });
    while (child.stdout.readableLength < 8192) {
      t.signal.throwIfAborted();
      await new Promise(setImmediate);
    }
    child.stdin.end("continue");
    await new Promise((resolve) => child.once("exit", resolve));
    await new Promise(setImmediate);
    assert.equal(closed, false);
    assert.equal(child.stdout.readableEnded, false);
    assert.ok(child.stdout.readableLength > 0);
    t.mock.timers.tick(60000);
    await finished;
    await close;
  }
);

for (const name of ["stdout", "stderr"]) {
  for (const blocked of ["data", "barrier"]) {
    test(`bounds post-exit ${name} forwarding with blocked ${blocked}`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const exitsBefore = process.listenerCount("exit");
      const child = Object.assign(new EventEmitter(), {
        kill: t.mock.fn(),
        stderr: new PassThrough(),
        stdout: new PassThrough()
      });
      const spawn = t.mock.method(childProcess, "spawn", () => child);
      const delay = t.mock.method(timers, "setTimeout", async () => undefined);
      const streams = {
        stderr: new PassThrough(),
        stdout: new PassThrough()
      };
      streams.stdout.resume();
      streams.stderr.resume();
      streams[name] = new Writable({
        highWaterMark: 1,
        write(chunk, _encoding, callback) {
          if (blocked === "barrier" && chunk.length > 0) {
            callback();
          }
        }
      });
      let outcome;
      const finished = runWidgetE2E(["nx.js"], {}, streams).then(
        () => {
          outcome = "resolved";
        },
        (error) => {
          outcome = error;
        }
      );
      t.after(async () => {
        if (child.listenerCount("error")) {
          child.emit("error", new Error("Fixture cleanup"));
        }
        for (const stream of [
          child.stdout,
          child.stderr,
          streams.stdout,
          streams.stderr
        ]) {
          stream.destroy();
        }
        await finished;
      });
      // The deadline must not count normal test execution before Nx exits.
      t.mock.timers.tick(60000);
      await new Promise(setImmediate);
      assert.equal(outcome, undefined);
      child.stdout.write(
        "RAI_E2E_STARTUP_GUARD_READY\n" +
          "Cypress failed to make a connection to the Chrome DevTools Protocol\n"
      );
      child.stderr.write("Error: connect ECONNREFUSED 127.0.0.1:59885\n");
      child.emit("exit", 1, undefined);
      if (blocked === "barrier") {
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 1, undefined);
      }
      await new Promise(setImmediate);
      t.mock.timers.tick(59999);
      await new Promise(setImmediate);
      assert.equal(outcome, undefined);
      t.mock.timers.tick(1);
      await new Promise(setImmediate);
      assert.ok(outcome instanceof Error);
      assert.match(outcome.message, /Timed out forwarding e2e output/);
      assert.equal(spawn.mock.callCount(), 1);
      assert.equal(delay.mock.callCount(), 0);
      assert.equal(process.listenerCount("exit"), exitsBefore);
      for (const source of [child.stdout, child.stderr]) {
        assert.ok(source.destroyed);
        for (const event of ["data", "end", "error"]) {
          assert.equal(source.listenerCount(event), 0);
        }
      }
      for (const event of ["exit", "close", "error"]) {
        assert.equal(child.listenerCount(event), 0);
      }
      assert.equal(streams[name].destroyed, false);
      const guard =
        spawn.mock.calls[0].arguments[2].env.RAI_WIDGET_E2E_STARTED_FILE;
      assert.equal(fs.existsSync(path.dirname(guard)), false);
    });
  }
}
