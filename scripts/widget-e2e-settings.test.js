// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

test("retries only bounded Windows sharing errors when replacing settings", (t) => {
  const source = fs.readFileSync(path.join(__dirname, "e2e-widget.js"), "utf8");
  const start = source.indexOf("function writeCypressSettings(");
  const end = source.indexOf("\nasync function e2e(", start);
  assert.ok(start > 0 && end > start);
  for (const [platform, code, failures, attempts] of [
    ["win32", "EPERM", 1, 2],
    ["win32", "EACCES", 2, 3],
    ["win32", "EBUSY", 5, 3],
    ["win32", "ENOSPC", 1, 1],
    ["linux", "EBUSY", 1, 1]
  ]) {
    const failure = Object.assign(new Error("rename failed"), { code });
    let remaining = failures;
    const renameSync = t.mock.fn(() => {
      if (remaining-- > 0) {
        throw failure;
      }
    });
    const directory = path.join(__dirname, "owned");
    const mockFs = {
      mkdtempSync: t.mock.fn(() => directory),
      renameSync,
      rmSync: t.mock.fn(),
      writeFileSync: t.mock.fn()
    };
    const wait = t.mock.fn();
    const context = {
      __dirname,
      Atomics: { wait },
      fs: mockFs,
      path,
      process: { platform }
    };
    vm.runInNewContext(source.slice(start, end), context);
    if (failures < attempts) {
      context.writeCypressSettings([]);
    } else {
      assert.throws(() => context.writeCypressSettings([]), failure);
    }
    assert.equal(renameSync.mock.callCount(), attempts);
    assert.equal(mockFs.writeFileSync.mock.callCount(), 1);
    const [temporary, target] = renameSync.mock.calls[0].arguments;
    for (const call of renameSync.mock.calls) {
      assert.deepEqual([...call.arguments], [temporary, target]);
    }
    assert.deepEqual(
      wait.mock.calls.map((call) => call.arguments[3]),
      new Array(attempts - 1).fill(50)
    );
    assert.equal(mockFs.rmSync.mock.callCount(), 1);
    assert.equal(mockFs.rmSync.mock.calls[0].arguments[0], directory);
  }
});
