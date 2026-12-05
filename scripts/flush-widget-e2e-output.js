// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const childProcess = require("child_process");
const { randomUUID } = require("crypto");
const { subscribe } = require("diagnostics_channel");
const fs = require("fs");
const { constants } = require("os");
const path = require("path");
const { Transform } = require("stream");

const { observeHandledSignals } = require("./observe-widget-e2e-signals");

const guardFile = process.env?.RAI_WIDGET_E2E_STARTED_FILE;
const drainFile = process.env?.RAI_WIDGET_E2E_DRAIN_FILE;
const isExecutor = Boolean(
  drainFile && path.basename(process.argv?.[1] || "") === "run-executor.js"
);
const patchFork = Boolean(guardFile && !isExecutor);
const originalFork = Object.getOwnPropertyDescriptor(childProcess, "fork");
const originalPipe = Object.getOwnPropertyDescriptor(
  Transform.prototype,
  "pipe"
);
const pipe = Reflect.get(Transform.prototype, "pipe");
const pending = new Set();
const acknowledgements = new Map();
const sources = new Set();
const state = {
  code: 0,
  exiting: false,
  flushing: false,
  incomplete: false,
  interruption: 0,
  normalExit: false,
  outputSeen: false,
  taskStarted: false
};
function markNonRetryable() {
  if (isExecutor && guardFile) {
    try {
      fs.appendFileSync(guardFile, "", { mode: 0o600 });
    } catch (error) {
      state.incomplete = true;
      console.error("Failed to record non-retryable executor:", error);
    }
  }
}
const stopObserving = observeHandledSignals(process, (signal) => {
  state.interruption ||= constants.signals[signal]
    ? 128 + constants.signals[signal]
    : 74;
  markNonRetryable();
});
if (isExecutor) {
  process.once("message", () => {
    state.taskStarted = true;
  });
}
const originalExit = Object.getOwnPropertyDescriptor(process, "exit");
let deadline;
const exit = (code) => {
  clearTimeout(deadline);
  stopObserving();
  Object.defineProperty(process, "exit", originalExit);
  if (patchFork) {
    Object.defineProperty(childProcess, "fork", originalFork);
  }
  if (isExecutor) {
    if (originalPipe) {
      Object.defineProperty(Transform.prototype, "pipe", originalPipe);
    } else {
      Reflect.deleteProperty(Transform.prototype, "pipe");
    }
  }
  Reflect.apply(originalExit.value, process, [
    (code === 0 || code === 1) && state.interruption ? state.interruption : code
  ]);
};
const preloadIndex = process.execArgv.indexOf(__filename);
// Inherit only through explicitly instrumented task forks, not plugin workers.
if (preloadIndex > 0) {
  process.execArgv.splice(preloadIndex - 1, 2);
}
process.on("exit", (code) => {
  if ((code === 0 || code === 1) && state.interruption) {
    process.exitCode = state.interruption;
  } else if (code === 1 && !state.normalExit) {
    process.exitCode = 74;
  }
});
const signalExits = new Set(
  Object.values(constants.signals).map((signal) => 128 + signal)
);
const executorPath = () =>
  path.join(path.dirname(process.argv?.[1] || __filename), "run-executor.js");
if (patchFork) {
  childProcess.fork = (...args) => {
    if (args[0] !== executorPath()) {
      return Reflect.apply(originalFork.value, childProcess, args);
    }
    const optionsIndex =
      args[1] && typeof args[1] === "object" && !Array.isArray(args[1]) ? 1 : 2;
    const options = args[optionsIndex] || {};
    const acknowledgement = path.join(
      path.dirname(guardFile),
      `${randomUUID()}.drained`
    );
    args[optionsIndex] = {
      ...options,
      env: {
        ...(options.env || process.env),
        RAI_WIDGET_E2E_DRAIN_FILE: acknowledgement
      },
      execArgv: [
        "--require",
        __filename,
        ...(options.execArgv || process.execArgv)
      ]
    };
    const child = Reflect.apply(originalFork.value, childProcess, args);
    state.taskStarted = true;
    pending.add(child);
    acknowledgements.set(child, acknowledgement);
    child.once("error", () => {
      state.incomplete = true;
      pending.delete(child);
      queueMicrotask(flush);
    });
    return child;
  };
}
subscribe("child_process", ({ process: child }) => {
  child.once("spawn", () => {
    if (
      !child.spawnargs.includes(isExecutor ? "--run-project" : executorPath())
    ) {
      return;
    }
    state.taskStarted = true;
    pending.add(child);
    if (isExecutor) {
      trackSource(child.stdout);
      trackSource(child.stderr);
    }
    child.once("exit", (code, signal) => {
      if (signal) {
        state.interruption ||= constants.signals[signal]
          ? 128 + constants.signals[signal]
          : 74;
      } else if (signalExits.has(code)) {
        state.interruption ||= code;
      }
      if (state.interruption || (code !== 0 && code !== 1)) {
        markNonRetryable();
      }
      if (state.exiting && state.interruption) {
        exit(state.interruption);
      }
    });
    child.once("close", (code, signal) => {
      if (!isExecutor && guardFile) {
        const acknowledgement = acknowledgements.get(child);
        state.incomplete ||=
          (code !== 0 && code !== 1) ||
          Boolean(signal) ||
          !acknowledgement ||
          !fs.existsSync(acknowledgement);
        acknowledgements.delete(child);
      }
      pending.delete(child);
      queueMicrotask(flush);
    });
  });
});
const finish = (code) => {
  if (state.incomplete) {
    exit(74);
    return;
  }
  try {
    if (isExecutor) {
      fs.writeFileSync(drainFile, "", { mode: 0o600 });
    }
  } catch (error) {
    console.error("Failed to acknowledge executor output:", error);
    exit(74);
    return;
  }
  state.normalExit = true;
  exit(code);
};
function flush() {
  if (
    !state.exiting ||
    state.flushing ||
    sources.size > 0 ||
    pending.size > 0
  ) {
    return;
  }
  state.flushing = true;
  let remaining = 2;
  const flushed = (error) => {
    if (error) {
      exit(74);
    } else if (--remaining === 0) {
      finish(state.code);
    }
  };
  process.stdout.write("", undefined, flushed);
  process.stderr.write("", undefined, flushed);
}
function trackSource(source) {
  if (
    !source ||
    source.readableEnded ||
    source.destroyed ||
    sources.has(source)
  ) {
    return;
  }
  state.outputSeen = true;
  sources.add(source);
  const finished = () => {
    state.incomplete ||= !source.readableEnded;
    source.removeListener("end", finished);
    source.removeListener("close", finished);
    sources.delete(source);
    queueMicrotask(flush);
  };
  source.once("end", finished);
  source.once("close", finished);
}
// Cypress filters stderr through asynchronous transforms before the final writer.
if (isExecutor) {
  Transform.prototype.pipe = function (...args) {
    trackSource(this);
    if (args[0] instanceof Transform) {
      trackSource(args[0]);
    }
    return Reflect.apply(pipe, this, args);
  };
}
// Plugin-worker Sockets remain live until Nx's native exit cleanup.
for (const destination of [process.stdout, process.stderr]) {
  destination.on("pipe", (source) => {
    if (source instanceof Transform) {
      trackSource(source);
    }
  });
}
process.exit = (code = process.exitCode ?? 0) => {
  if ((code !== 0 && code !== 1) || state.interruption) {
    exit(code);
  } else if (!state.taskStarted && !state.outputSeen) {
    finish(code);
  } else if (!state.exiting) {
    state.exiting = true;
    state.code = code;
    // A live task may need Nx's native exit cleanup to close its pipes.
    deadline = setTimeout(() => exit(74), 60000);
    flush();
  }
};
