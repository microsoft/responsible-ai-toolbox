// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough, Writable } = require("node:stream");
const { test } = require("node:test");
const timers = require("node:timers/promises");

const { runWidgetE2E } = require("./run-widget-e2e");
const startupMessage =
  "Cypress failed to make a connection to the Chrome DevTools Protocol after retrying for 50 seconds.";
const guardReady = "RAI_E2E_STARTUP_GUARD_READY";
const failedRun = /Failed to run e2e/;
const refusedMessage = "Error: connect ECONNREFUSED 127.0.0.1:59885";
const startupFailure = {
  code: 1,
  stderr: [refusedMessage],
  stdout: [guardReady, startupMessage]
};
const args = ["nx.js", "e2e", "widget-e2e", "--browser", "chrome"];
const options = { cwd: process.cwd(), env: { ...process.env } };

function setup(t, attempts) {
  const stdout = [];
  const stderr = [];
  const delays = [];
  const streams = { stderr: new PassThrough(), stdout: new PassThrough() };
  streams.stderr.on("data", (chunk) => stderr.push(chunk.toString()));
  streams.stdout.on("data", (chunk) => stdout.push(chunk.toString()));
  t.mock.method(timers, "setTimeout", async (milliseconds) => {
    delays.push(milliseconds);
  });
  const spawn = t.mock.method(childProcess, "spawn", () => {
    const attempt = attempts.shift();
    assert.ok(attempt, "Unexpected extra browser launch");
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = t.mock.fn();
    queueMicrotask(() => {
      for (const chunk of attempt.stdout || []) {
        child.stdout.write(chunk);
      }
      for (const chunk of attempt.stderr || []) {
        child.stderr.write(chunk);
      }
      child.stdout.end();
      child.stderr.end();
      if (attempt.error) {
        child.emit("error", attempt.error);
      }
      child.emit("close", attempt.code, attempt.signal);
    });
    return child;
  });
  return { delays, spawn, stderr, stdout, streams };
}

test("does not retry a successful run", async (t) => {
  const { spawn, delays, streams } = setup(t, [{ code: 0 }]);
  await runWidgetE2E(args, options, streams);
  assert.equal(spawn.mock.callCount(), 1);
  assert.deepEqual(delays, []);
});

test("retries a CDP startup failure once, preserving arguments and both logs", async (t) => {
  const framedMessage = [
    `widget-e2e: ${startupMessage.slice(0, 30)}\r\n`,
    `widget-e2e: ${startupMessage.slice(30)}\r\n`
  ];
  const { spawn, delays, stdout, stderr, streams } = setup(t, [
    {
      ...startupFailure,
      stdout: [guardReady, ...framedMessage]
    },
    {
      code: 0,
      stderr: ["second attempt stderr"],
      stdout: ["second attempt stdout"]
    }
  ]);
  await runWidgetE2E(args, options, streams);
  assert.equal(spawn.mock.callCount(), 2);
  assert.deepEqual(delays, [5000]);
  for (const call of spawn.mock.calls) {
    const startedFile = call.arguments[2].env.RAI_WIDGET_E2E_STARTED_FILE;
    assert.deepEqual(call.arguments, [
      process.execPath,
      ["--require", require.resolve("./flush-widget-e2e-output"), ...args],
      {
        ...options,
        env: { ...options.env, RAI_WIDGET_E2E_STARTED_FILE: startedFile },
        stdio: ["inherit", "pipe", "pipe"]
      }
    ]);
  }
  assert.ok(stdout.join("").includes(framedMessage.join("")));
  assert.ok(stdout.join("").includes("second attempt stdout"));
  assert.ok(stderr.join("").includes(refusedMessage));
  assert.ok(stderr.join("").includes("second attempt stderr"));
});

test("retries Nx-split loopback refusals without changing their logs", async (t) => {
  for (const host of ["127.0.0.1", "::1", "[::1]"]) {
    const message = `Error: connect ECONNREFUSED ${host}:59885`;
    const split = message.indexOf(host) + host.length - 1;
    const framedRefusal = [
      `widget-e2e: ${message.slice(0, split)}\r\n`,
      `widget-e2e: ${message.slice(split)}\r\n`,
      `widget-e2e: Cy${"press ".repeat(400)}`,
      "\r\nwidget-e2e: Cy\r\nwidget-e2e: press exited before any specs\r\n"
    ];
    const { spawn, delays, stderr, streams } = setup(t, [
      { ...startupFailure, stderr: [...framedRefusal, "::endgroup::\n"] },
      { code: 0 }
    ]);
    await runWidgetE2E(args, options, streams);
    assert.equal(spawn.mock.callCount(), 2);
    assert.deepEqual(delays, [5000]);
    assert.ok(stderr.join("").includes(framedRefusal.join("")));
  }
});

test("fails after the second startup failure", async (t) => {
  const { spawn, delays, streams } = setup(t, [startupFailure, startupFailure]);
  await assert.rejects(runWidgetE2E(args, options, streams), failedRun);
  assert.equal(spawn.mock.callCount(), 2);
  assert.deepEqual(delays, [5000]);
});

test("does not retry an assertion failure", async (t) => {
  const { spawn, delays, streams } = setup(t, [
    { code: 1, stderr: ["AssertionError: expected Row 4, got Row 84"] }
  ]);
  await assert.rejects(runWidgetE2E(args, options, streams), failedRun);
  assert.equal(spawn.mock.callCount(), 1);
  assert.deepEqual(delays, []);
});

test("does not retry after an Nx-split test-start marker", async (t) => {
  const { spawn, delays, streams } = setup(t, [
    {
      ...startupFailure,
      stdout: [
        guardReady,
        "\u001B[32mwidget-e2e:\u001B[0m RAI_E2E_TESTS_\r\n",
        `\u001B[32mwidget-e2e:\u001B[0m STARTED\r\n${" ".repeat(
          4096
        )}${startupMessage}`
      ]
    }
  ]);
  await assert.rejects(runWidgetE2E(args, options, streams), failedRun);
  assert.equal(spawn.mock.callCount(), 1);
  assert.deepEqual(delays, []);
});

test("does not retry when the test-start guard is unavailable", async (t) => {
  const { spawn, delays, streams } = setup(t, [
    { ...startupFailure, stdout: [startupMessage] }
  ]);
  await assert.rejects(runWidgetE2E(args, options, streams), failedRun);
  assert.equal(spawn.mock.callCount(), 1);
  assert.deepEqual(delays, []);
});

test("does not retry an unrelated refused connection", async (t) => {
  const { spawn, delays, streams } = setup(t, [
    {
      ...startupFailure,
      stdout: [guardReady, "Connecting to the Chrome DevTools Protocol"]
    }
  ]);
  await assert.rejects(runWidgetE2E(args, options, streams), failedRun);
  assert.equal(spawn.mock.callCount(), 1);
  assert.deepEqual(delays, []);
});

test("does not retry a CDP failure without a refused connection", async (t) => {
  const { spawn, delays, streams } = setup(t, [
    { ...startupFailure, stderr: [] }
  ]);
  await assert.rejects(runWidgetE2E(args, options, streams), failedRun);
  assert.equal(spawn.mock.callCount(), 1);
  assert.deepEqual(delays, []);
});

test("does not retry a non-loopback CDP connection failure", async (t) => {
  for (const host of [
    "10.1.2.3",
    "::1:1234",
    "::1:1abc",
    "[::1:1234]",
    "::1:1234%eth0",
    "::1:192.168.1.1"
  ]) {
    const message = `Error: connect ECONNREFUSED ${host}:59885`;
    for (let split = 1; split < message.length; split++) {
      const { spawn, delays, streams } = setup(t, [
        {
          ...startupFailure,
          stderr: [`${message.slice(0, split)}\n`, message.slice(split)]
        }
      ]);
      await assert.rejects(runWidgetE2E(args, options, streams), failedRun);
      assert.equal(spawn.mock.callCount(), 1);
      assert.deepEqual(delays, []);
    }
  }
});

test("rejects non-loopback refusals across split Nx prefixes", async (t) => {
  for (const prefix of [
    "widget-e2e: ",
    "\u001B[1m\u001B[32mwidget-e2e:\u001B[39m\u001B[22m "
  ]) {
    const refusal = `${prefix}Error: connect ECONNREFUSED ::1:1234\r\n${prefix}:59885\r\n`;
    for (let split = 1; split < refusal.length; split++) {
      const { spawn, delays, streams } = setup(t, [
        {
          ...startupFailure,
          stderr: [refusal.slice(0, split), refusal.slice(split)]
        }
      ]);
      await assert.rejects(runWidgetE2E(args, options, streams), failedRun);
      assert.equal(spawn.mock.callCount(), 1);
      assert.deepEqual(delays, []);
    }
  }
});

test("does not retry a terminated process", async (t) => {
  const { spawn, delays, streams } = setup(t, [
    { ...startupFailure, signal: "SIGTERM" }
  ]);
  await assert.rejects(runWidgetE2E(args, options, streams), /signal SIGTERM/);
  assert.equal(spawn.mock.callCount(), 1);
  assert.deepEqual(delays, []);
});

test("does not retry interrupted or incomplete Nx output", async (t) => {
  for (const code of [130, 74]) {
    const { spawn, delays, streams } = setup(t, [{ ...startupFailure, code }]);
    await assert.rejects(
      runWidgetE2E(args, options, streams),
      new RegExp(`exit ${code}, signal none`)
    );
    assert.equal(spawn.mock.callCount(), 1);
    assert.deepEqual(delays, []);
  }
});

test("propagates process-launch errors without retrying or leaking exit handlers", async (t) => {
  const error = new Error("spawn ENOENT");
  const exitsBefore = process.listenerCount("exit");
  const { spawn, delays, streams } = setup(t, [{ error }]);
  await assert.rejects(runWidgetE2E(args, options, streams), error);
  assert.equal(spawn.mock.callCount(), 1);
  assert.deepEqual(delays, []);
  assert.equal(process.listenerCount("exit"), exitsBefore);
});

test("waits for backpressured stdout and stderr before completing", async (t) => {
  setup(t, [
    {
      code: 0,
      stderr: ["first stderr\n", "stderr complete\n"],
      stdout: ["first stdout\n", "stdout complete\n"]
    }
  ]);
  const streams = {};
  const outputs = [];
  for (const [name, marker] of [
    ["stdout", "stdout complete"],
    ["stderr", "stderr complete"]
  ]) {
    const chunks = [];
    const sink = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback) {
        setImmediate(() => {
          chunks.push(chunk.toString());
          callback();
        });
      }
    });
    streams[name] = sink;
    t.after(async () => {
      await new Promise((resolve) => sink.end(resolve));
    });
    outputs.push({ chunks, marker, sink });
  }
  await runWidgetE2E(args, options, streams);
  for (const { chunks, marker, sink } of outputs) {
    assert.equal(sink.writableLength, 0);
    assert.ok(chunks.join("").includes(marker));
  }
});
