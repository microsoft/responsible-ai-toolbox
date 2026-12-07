const { spawnSync, spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const _ = require("lodash");
const commander = require("commander");
const { exit } = require("process");
const { runWidgetE2E } = require("./run-widget-e2e");

const nxPath = require.resolve("nx/bin/nx");
const baseDir = path.join(__dirname, "../notebooks/responsibleaidashboard");
const tabularDir = path.join(baseDir, "tabular");
const visionDir = path.join(baseDir, "vision");
const textDir = path.join(baseDir, "text");
const filePrefix = "responsibleaidashboard-";
// Please add notebook name into the appropriate 'fileNames' array only when you are adding e2e tests to that notebook.
// Keep this list in sync with .github/workflows/CI-e2e-notebooks.yml and/or .github/workflows/CI-e2e-notebooks-vision.yml
const tabularFileNames = [
  "responsibleaidashboard-census-classification-model-debugging",
  "responsibleaidashboard-diabetes-regression-model-debugging",
  "responsibleaidashboard-housing-classification-model-debugging",
  "responsibleaidashboard-diabetes-decision-making",
  "responsibleaidashboard-housing-decision-making",
  "responsibleaidashboard-multiclass-dnn-model-debugging",
  "responsibleaidashboard-orange-juice-forecasting"
];
const visionFileNames = [
  "responsibleaidashboard-fridge-image-classification-model-debugging",
  "responsibleaidashboard-fridge-multilabel-image-classification-model-debugging",
  "responsibleaidashboard-fridge-object-detection-model-debugging"
];
const textFileNames = [
  "responsibleaidashboard-DBPedia-text-classification-model-debugging",
  "responsibleaidashboard-blbooksgenre-binary-text-classification-model-debugging",
  "responsibleaidashboard-covid-event-multilabel-text-classification-model-debugging"
];
const ignoredFiles = [
  "responsibleaidashboard-question-answering-model-debugging",
  "responsibleaidashboard-openai-model-debugging"
];
const fileNames = tabularFileNames
  .concat(visionFileNames)
  .concat(textFileNames);
const notebookHostReg = /^ResponsibleAI started at (http:\/\/localhost:\d+)$/m;
const serveHostReg = /Web Development Server is listening at\s+(.*)$/m;
const timeout = Number(process.env.E2E_WIDGET_TIMEOUT_SECONDS || 4800);
if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 2147483) {
  throw new Error("E2E_WIDGET_TIMEOUT_SECONDS must be a positive number.");
}

/**
 *
 * @param {string} notebook
 * @returns {string}
 */
function getDirForNotebook(notebook) {
  if (notebook.endsWith(".py")) {
    notebook = notebook.replace(".py", "");
  }
  if (visionFileNames.includes(notebook)) {
    return visionDir;
  } else if (textFileNames.includes(notebook)) {
    return textDir;
  } else if (tabularFileNames.includes(notebook)) {
    return tabularDir;
  } else {
    throw new Error(`Notebook ${notebook} not found.`);
  }
}

function getFilesFromNotebookDirs() {
  return fs
    .readdirSync(tabularDir)
    .concat(fs.readdirSync(visionDir))
    .concat(fs.readdirSync(textDir));
}

/**
 *
 * @param {string} host
 * @returns {Promise<string>}
 */
async function serve(host) {
  console.log(`Running nx serve`);
  const timer = setTimeout(() => {
    throw new Error(`serve timeout.`);
  }, timeout * 1000);
  const nbProcess = spawn("node", [nxPath, "serve", "widget"], {
    cwd: path.join(__dirname, ".."),
    env: {
      NX_based_url: host
    }
  });
  nbProcess.on("exit", () => {
    throw new Error(`Failed to run serve`);
  });
  return new Promise((resolve) => {
    let stdout = "";
    const handleOutput = (data) => {
      const message = data.toString();
      stdout += message;
      console.log(message);
      if (serveHostReg.test(stdout)) {
        clearTimeout(timer);
        resolve(serveHostReg.exec(stdout)[1]);
      }
    };
    nbProcess.stdout.on("data", handleOutput);
    nbProcess.stderr.on("data", handleOutput);
    nbProcess.stdout.on("error", (error) => {
      throw error;
    });
  });
}

/**
 *
 * @param {string} name
 * @returns {Promise<string>}
 */
async function runNotebook(name) {
  console.log(`Running ${name}`);
  const timer = setTimeout(() => {
    throw new Error(`${name} timeout.`);
  }, timeout * 1000);
  const dir = getDirForNotebook(name);
  const nbProcess = spawn("python", ["-i", path.join(dir, name)]);
  nbProcess.on("exit", () => {
    throw new Error(`Failed to run notebook ${name}`);
  });
  return new Promise((resolve) => {
    let stdout = "";
    const handleOutput = (data) => {
      const message = data.toString();
      stdout += message;
      console.log(message);
      if (notebookHostReg.test(stdout)) {
        clearTimeout(timer);
        resolve(notebookHostReg.exec(stdout)[1]);
      }
    };
    nbProcess.stdout.on("data", handleOutput);
    nbProcess.stderr.on("data", handleOutput);
    nbProcess.stdout.on("error", (error) => {
      throw error;
    });
  });
}

function addFlightsInFile(path, flights) {
  if (!fs.existsSync(path)) {
    throw new Error(`${path} does not exist.`);
  }
  let content = fs.readFileSync(path, { encoding: "utf-8" });
  let startIndex = 0;
  const dashboardConstructorCall = "ResponsibleAIDashboard(";
  while (startIndex < content.length) {
    startIndex = content.indexOf(dashboardConstructorCall, startIndex);
    if (startIndex === -1) {
      break;
    }
    let dashboardArgsIndex = startIndex + dashboardConstructorCall.length;
    let parenthesesBalance = 1;
    while (parenthesesBalance > 0) {
      if (content.at(dashboardArgsIndex) === "(") {
        parenthesesBalance += 1;
      } else if (content.at(dashboardArgsIndex) === ")") {
        parenthesesBalance -= 1;
      }
      dashboardArgsIndex += 1;
    }
    content =
      content.slice(0, dashboardArgsIndex - 1) +
      `, feature_flights="${flights.split(",").join("&")}")` +
      content.slice(dashboardArgsIndex);
    startIndex = dashboardArgsIndex + 1;
  }
  console.log(`writing notebook with flights to ${path}`);
  fs.writeFileSync(path, content, { encoding: "utf-8" });
}

function checkIfAllNotebooksHaveTests() {
  console.log(`Checking if all notebooks under ${baseDir} have tests`);
  const files = getFilesFromNotebookDirs()
    .filter((f) => f.startsWith(filePrefix) && f.endsWith(".ipynb"))
    .map((f) => f.replace(".ipynb", ""))
    .filter((f) => !ignoredFiles.includes(f));
  const allNotebooksHaveTests = _.isEqual(_.sortBy(files), _.sortBy(fileNames));
  if (!allNotebooksHaveTests) {
    throw new Error(
      `Some of the notebooks don't have tests. If a new notebook is added, Please add tests.`
    );
  }
  console.log(`All notebooks have tests.`);
}

function convertNotebooks(notebook, flights) {
  console.log("Converting notebooks");
  for (var fileName of fileNames) {
    if (notebook && fileName !== notebook) {
      console.log(`Skipping ${fileName}. Looking for ${notebook} only.`);
      continue;
    }
    const dir = getDirForNotebook(fileName);
    if (flights) {
      // flights were passed (not just -f without flights arg)
      console.log(
        `Converting notebook ${fileName} with flights ${flights.toString()}\r\n`
      );
    } else {
      // no flights were passed
      console.log(`Converting notebook ${fileName} with no flights.\r\n`);
    }
    const { status, stderr } = spawnSync(
      "jupyter",
      ["nbconvert", path.join(dir, `${fileName}.ipynb`), "--to", "script"],
      {
        stdio: "inherit"
      }
    );
    if (status) {
      throw new Error(`Failed to convert notebook:\r\n\r\n${stderr}`);
    }
    if (flights) {
      addFlightsInFile(path.join(dir, `${fileName}.py`), flights);
    }
    console.log(`Converted notebook ${fileName}\r\n`);
  }
}
/**
 * @typedef {Object} Host
 * @property {string} file
 * @property {string} host
 */
/**
 * @returns {Host[]}
 */
async function runNotebooks(selectedNotebook, host) {
  let files = getFilesFromNotebookDirs().filter(
    (f) => f.startsWith(filePrefix) && f.endsWith(".py")
  );
  console.log("Available notebooks:");
  files.forEach((file) => {
    console.log(`    ${file}`);
  });
  if (selectedNotebook) {
    const nbFileName = `${selectedNotebook}.py`;
    if (host) {
      files = [nbFileName];
    } else {
      console.log(`Should only run ${nbFileName}`);
      files = files.filter((f) => f === nbFileName);
      if (files.length === 0) {
        console.log(`Could not find any matching notebook for ${nbFileName}.`);
        exit(1);
      }
    }
  }
  const hosts = [];
  for (const f of files) {
    host = host || (await runNotebook(f));
    hosts.push({ file: f, host: host });
    console.log(`file: ${f}, host: ${host}`);
  }
  return hosts;
}

/**
 *
 * @param {Host[]} hosts
 */
function writeCypressSettings(hosts) {
  const target = path.join(__dirname, "../apps/widget-e2e/cypress.env.json");
  const directory = fs.mkdtempSync(`${target}.`);
  try {
    const temporary = path.join(directory, "cypress.env.json");
    fs.writeFileSync(
      temporary,
      JSON.stringify({
        hosts: Object.fromEntries(hosts.map(({ file, host }) => [file, host]))
      })
    );
    for (let attempt = 1; ; attempt++) {
      try {
        fs.renameSync(temporary, target);
        break;
      } catch (error) {
        if (
          process.platform !== "win32" ||
          attempt >= 3 ||
          !["EACCES", "EBUSY", "EPERM"].includes(error.code)
        ) {
          throw error;
        }
        // Windows readers can briefly deny replacement without blocking writes.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
  } finally {
    fs.rmSync(directory, { force: true, recursive: true });
  }
}

async function e2e(watch, selectedNotebook, selectedSpec, flights, hosts) {
  console.log(`Running e2e for notebook ${selectedNotebook}`);
  const e2eEnv = { ...process.env };
  if (!watch) {
    e2eEnv.RAI_WIDGET_E2E_HOSTS = JSON.stringify(
      Object.fromEntries(hosts.map(({ file, host }) => [file, host]))
    );
  }
  if (process.platform === "win32") {
    e2eEnv.ELECTRON_EXTRA_LAUNCH_ARGS = [
      process.env.ELECTRON_EXTRA_LAUNCH_ARGS,
      "--disable-gpu-sandbox"
    ]
      .filter(Boolean)
      .join(" ");
  }
  const browserArgs =
    process.platform === "win32" ? ["--browser", "chrome"] : [];
  let notebookArgs = [];
  if (selectedNotebook) {
    // remove prefix "responsibleaidashboard"
    // remove dashes and make camel case
    let notebookKey = selectedNotebook.substring(
      "responsibleaidashboard".length,
      selectedNotebook.length
    );
    notebookKey = notebookKey
      .split("-")
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join("");
    if (flights) {
      // append flights (if any) with first letter capitalized
      notebookKey =
        notebookKey +
        flights
          .split(",")
          .map((flight) => flight.charAt(0).toUpperCase() + flight.slice(1))
          .join("");
    }
    console.log(
      `Determined notebook key ${notebookKey} for notebook ${selectedNotebook}.`
    );
    const spec = selectedSpec ? `**/${selectedSpec}` : "**";
    notebookArgs = ["--spec", `**/responsibleaitoolbox${notebookKey}/${spec}`];
  }
  const args = [nxPath, "e2e", "widget-e2e", ...notebookArgs, ...browserArgs];
  const options = { cwd: path.join(__dirname, ".."), env: e2eEnv };
  if (watch) {
    const { status, stderr } = spawnSync("node", [...args, "--watch"], {
      ...options,
      stdio: "inherit"
    });
    if (status) {
      throw new Error(`Failed to run e2e:\r\n\r\n${stderr}`);
    }
  } else {
    await runWidgetE2E(args, options);
  }
  console.log("e2e finished\r\n");
}

async function main() {
  commander
    .option("-w, --watch", "Watch mode")
    .option("--skipgen", "Skip notebook generation")
    .option(
      "--host [host]",
      "Skip notebook running and use host provided to run e2e: use full url 'http://localhost:5000' or port number"
    )
    .option("-n, --notebook [notebook]", "Run specific notebook")
    .option("-s, --spec [spec]", "Run a specific spec for the notebook")
    .option(
      "-f, --flights [flights]",
      "Use flights separated by comma (no whitespace). Not specifying flights means that no flights are used."
    )
    .parse(process.argv)
    .outputHelp();
  const skipgen = commander.opts().skipgen;
  const watch = commander.opts().watch;
  let host = commander.opts().host;
  if (host && !isNaN(parseInt(host))) {
    host = `http://localhost:${host}`;
  }
  const notebook = commander.opts().notebook;
  const spec = commander.opts().spec;
  if (host && !notebook) {
    throw new Error("Notebook is required when host is specified.");
  }
  if (spec && !notebook) {
    throw new Error("Notebook is required when spec is specified.");
  }
  let flights = commander.opts().flights;
  console.log("Checking flights: " + flights);
  if (flights?.toString() === "true") {
    // -f passed without arguments
    flights = undefined;
    console.log("setting flights to undefined!!!");
  }
  checkIfAllNotebooksHaveTests();
  if (!skipgen && !host) {
    convertNotebooks(notebook, flights);
  } else {
    console.log("Skipping converting notebooks", skipgen, host);
  }

  if (host && watch) {
    host = await serve(host);
  }
  console.log(`Running watch mode on ${host}`);

  const hosts = await runNotebooks(notebook, host);
  writeCypressSettings(hosts);
  for (var fileName of fileNames) {
    if (notebook && fileName !== notebook) {
      console.log(
        `Skipping e2e for ${fileName}. Looking for ${notebook} only.`
      );
      continue;
    }
    await e2e(watch, fileName, spec, flights, hosts);
  }
  process.exit(0);
}

function onExit() {
  console.log("Existing e2e");
}
async function onExitRequested() {
  process.exit();
}

main();

process.stdin.resume();
process.on("SIGINT", () => {
  process.exit(commander.opts().watch ? 0 : 130);
});
if (!commander.opts().watch) {
  process.on("SIGTERM", () => process.exit(143));
  process.on("SIGHUP", () => process.exit(129));
  process.on("SIGBREAK", () => process.exit(149));
}

// catches "kill pid" (for example: nodemon restart)
process.on("SIGUSR1", onExitRequested);
process.on("SIGUSR2", onExitRequested);

process.on("exit", onExit);
