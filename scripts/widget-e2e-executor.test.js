// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { test } = require("node:test");
const timers = require("node:timers/promises");

const { runWidgetE2E } = require("./run-widget-e2e");

const startup = `
  console.log("RAI_E2E_STARTUP_GUARD_READY");
  console.log("Cypress failed to make a connection to the Chrome DevTools Protocol");
  console.error("Error: connect ECONNREFUSED 127.0.0.1:59885\\n    at startup");
`;

function setup(
  t,
  binarySource,
  { abrupt = false, handledAt, handledSignal, queued = false, signal } = {}
) {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "rai-executor-test-")
  );
  t.after(() => fs.rmSync(directory, { recursive: true }));
  t.mock.method(timers, "setTimeout", () => Promise.resolve());
  const outputs = { stderr: [], stdout: [] };
  const streams = { stderr: new PassThrough(), stdout: new PassThrough() };
  for (const name of ["stdout", "stderr"]) {
    streams[name].on("data", (chunk) => outputs[name].push(chunk.toString()));
  }
  const entry = path.join(directory, "nx.js");
  const signalHandler = `
    process.once(${JSON.stringify(handledSignal)}, () => {
      require("node:fs").writeFileSync(
        require("node:path").join(__dirname, "handled"),
        ${JSON.stringify(handledSignal)}
      );
      if (${handledAt === "root" && handledSignal === "SIGINT"}) {
        for (const stream of [process.stdout, process.stderr]) {
          stream.write = (_chunk, _encoding, callback) => {
            if (callback) callback();
            return true;
          };
        }
      }
    });
  `;
  fs.writeFileSync(
    entry,
    `
    const { fork } = require("node:child_process");
    const { PassThrough, Writable } = require("node:stream");
    ${
      handledAt === "root"
        ? `
    ${signalHandler}
    const schedule = setTimeout;
    global.setTimeout = (callback, delay, ...args) =>
      schedule(callback, delay === 60000 ? 1000 : delay, ...args);
    const destination = process.stdout;
    Object.defineProperty(process, "stdout", { value: new Writable({
      write(chunk, encoding, callback) {
        setTimeout(() => destination.write(chunk, encoding, callback), 20);
      }
    }) });
    `
        : ""
    }
    const child = fork(require("node:path").join(__dirname, "run-executor.js"), [], {
      stdio: ["ignore", "pipe", "pipe", "ipc"]
    });
    child.stdout.pipe(new PassThrough()).pipe(process.stdout);
    child.stderr.pipe(new PassThrough()).pipe(process.stderr);
    child.once("close", code => {
      process.exit(code === 0 ? 0 : 1);
      ${
        handledAt === "root"
          ? `process.emit(${JSON.stringify(handledSignal)});`
          : ""
      }
    });
  `
  );
  fs.writeFileSync(
    path.join(directory, "run-executor.js"),
    `
    const { spawn } = require("node:child_process");
    const { PassThrough, Transform, Writable } = require("node:stream");
    ${handledAt === "executor" ? signalHandler : ""}
    console.log("GUARD_FILE:" + process.env.RAI_WIDGET_E2E_STARTED_FILE);
    if (${queued}) {
      for (const name of ["stdout", "stderr"]) {
        const destination = process[name];
        Object.defineProperty(process, name, { value: new Writable({
          highWaterMark: 1,
          write(chunk, encoding, callback) {
            setImmediate(() => destination.write(chunk, encoding, callback));
          }
        }) });
      }
    }
    const child = spawn(process.execPath, [
      require("node:path").join(__dirname, "cypress.js"), "--run-project", __dirname
    ], { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pipe(process.stdout, { end: false });
    if (${Boolean(signal)}) {
      child.stdout.once("data", () => {
        setTimeout(() => child.kill(${JSON.stringify(
          signal || "SIGTERM"
        )}), 20);
      });
    }
    const source = new PassThrough();
    const filter = new Transform({
      transform(chunk, encoding, callback) {
        setImmediate(() => process.stderr.write(chunk, encoding, callback));
      }
    });
    source.pipe(filter).resume();
    child.stderr.on("data", chunk => source.write(chunk));
    child.once("close", () => source.end());
    child.once("exit", (code, signal) => {
      if (${queued}) {
        process.stdout.write("EXECUTOR_STDOUT_TAIL|".repeat(8192));
        process.stderr.write("EXECUTOR_STDERR_TAIL|".repeat(8192));
      }
      if (${abrupt}) process.reallyExit(1);
      ${
        handledAt === "executor"
          ? `process.emit(${JSON.stringify(handledSignal)});`
          : ""
      }
      // Cypress maps a binary SIGINT to success; Nx loses other signal statuses.
      process.exit(signal === "SIGINT" || code === 0 ? 0 : 1);
    });
  `
  );
  fs.writeFileSync(
    path.join(directory, "cypress.js"),
    `
    const fs = require("node:fs"), path = require("node:path");
    const launches = path.join(__dirname, "launches");
    fs.appendFileSync(launches, "launch\\n");
    ${binarySource}
  `
  );
  return { directory, entry, outputs, streams };
}

test("preserves nested Cypress interruptions and rejects nonstandard failures", async (t) => {
  for (const [signal, code] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
    ["", 1]
  ]) {
    const { directory, entry, streams } = setup(
      t,
      `${startup} ${
        signal ? "setInterval(() => {}, 1000);" : "process.exit(2);"
      }`,
      { signal }
    );
    await assert.rejects(
      runWidgetE2E([entry], { cwd: directory }, streams),
      new RegExp(`exit ${code}, signal none`)
    );
    assert.equal(
      fs.readFileSync(path.join(directory, "launches"), "utf8"),
      "launch\n"
    );
  }
});

test("preserves handled root and executor signals during output drain", async (t) => {
  for (const handledAt of ["root", "executor"]) {
    for (const [handledSignal, code] of [
      ["SIGINT", 130],
      ["SIGTERM", 143]
    ]) {
      const { directory, entry, streams } = setup(
        t,
        `${startup} process.exit(1);`,
        { handledAt, handledSignal }
      );
      await assert.rejects(
        runWidgetE2E([entry], { cwd: directory }, streams),
        new RegExp(`exit ${code}, signal none`)
      );
      assert.equal(
        fs.readFileSync(path.join(directory, "handled"), "utf8"),
        handledSignal
      );
      assert.equal(
        fs.readFileSync(path.join(directory, "launches"), "utf8"),
        "launch\n"
      );
    }
  }
});

test("drains executor writes and nested Cypress filter queues before retrying", async (t) => {
  const { directory, entry, outputs, streams } = setup(
    t,
    `
    ${startup}
    const first = fs.readFileSync(launches, "utf8") === "launch\\n";
    process.stdout.write("BINARY_STDOUT_PAYLOAD|".repeat(8192), () => {
      process.stderr.write("BINARY_STDERR_PAYLOAD|".repeat(8192), () => {
        process.exit(first ? 1 : 0);
      });
    });
  `,
    { queued: true }
  );
  await runWidgetE2E([entry], { cwd: directory }, streams);
  for (const name of ["stdout", "stderr"]) {
    const output = outputs[name].join("");
    for (const prefix of ["BINARY", "EXECUTOR"]) {
      const marker =
        prefix === "BINARY"
          ? `${prefix}_${name.toUpperCase()}_PAYLOAD\\|`
          : `${prefix}_${name.toUpperCase()}_TAIL\\|`;
      assert.equal(output.match(new RegExp(marker, "g")).length, 16384);
    }
  }
  const [, guard] = outputs.stdout.join("").match(/GUARD_FILE:(.+)/);
  assert.equal(fs.existsSync(path.dirname(guard.trim())), false);
});

test("fails closed when an executor exits without acknowledging its drain", async (t) => {
  const { directory, entry, streams } = setup(
    t,
    `${startup} process.exit(1);`,
    {
      abrupt: true
    }
  );
  await assert.rejects(
    runWidgetE2E([entry], { cwd: directory }, streams),
    /exit 74, signal none/
  );
  assert.equal(
    fs.readFileSync(path.join(directory, "launches"), "utf8"),
    "launch\n"
  );
});

test("never retries when nested Cypress loses its queued test-start marker", async (t) => {
  const { directory, entry, outputs, streams } = setup(
    t,
    `
    ${startup}
    fs.appendFileSync(process.env.RAI_WIDGET_E2E_STARTED_FILE, "");
    const destination = process.stdout;
    Object.defineProperty(process, "stdout", {
      value: new (require("node:stream").Writable)({
        write(chunk, encoding, callback) {
          setImmediate(() => destination.write(chunk, encoding, callback));
        }
      })
    });
    process.stdout.write("RAI_E2E_TESTS_STARTED\\n");
    throw new Error("fatal in Cypress after hooks began");
  `
  );
  t.mock.method(os, "tmpdir", () => path.relative(".", directory));
  await assert.rejects(
    runWidgetE2E([entry], { cwd: directory }, streams),
    /exit 1, signal none/
  );
  const stdout = outputs.stdout.join("");
  assert.ok(!stdout.includes("RAI_E2E_TESTS_STARTED"));
  assert.equal(
    fs.readFileSync(path.join(directory, "launches"), "utf8"),
    "launch\n"
  );
  const [, guard] = stdout.match(/GUARD_FILE:(.+)/);
  assert.equal(fs.existsSync(path.dirname(guard.trim())), false);
});
