// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const terminationSignals = new Set(["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]);

function observeHandledSignals(target, onSignal) {
  const observers = new Map();
  let stopped = false;
  function refresh(signal, adding = false) {
    if (stopped || !terminationSignals.has(signal)) {
      return;
    }
    const observer = observers.get(signal);
    const handled = target
      .listeners(signal)
      .some((listener) => listener !== observer);
    if ((handled || adding) && !observer) {
      const listener = () => onSignal(signal);
      observers.set(signal, listener);
      target.prependListener(signal, listener);
    } else if (!handled && !adding && observer) {
      observers.delete(signal);
      target.removeListener(signal, observer);
    } else if (
      handled &&
      observer &&
      target.listeners(signal)[0] !== observer
    ) {
      target.removeListener(signal, observer);
    }
  }
  const added = (signal, listener) => {
    if (terminationSignals.has(signal) && listener !== observers.get(signal)) {
      refresh(signal, true);
      queueMicrotask(() => refresh(signal));
    }
  };
  const removed = (signal, listener) => {
    if (listener === observers.get(signal)) {
      observers.delete(signal);
    }
    refresh(signal);
  };
  // Observe only while real handlers exist, so unhandled signals stay native.
  target.on("newListener", added);
  target.on("removeListener", removed);
  for (const signal of terminationSignals) {
    refresh(signal);
  }
  return () => {
    stopped = true;
    target.removeListener("newListener", added);
    target.removeListener("removeListener", removed);
    for (const [signal, listener] of observers) {
      target.removeListener(signal, listener);
    }
    observers.clear();
  };
}

module.exports = { observeHandledSignals };
