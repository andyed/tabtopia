import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";

const LOGGER_SOURCE = await readFile(new URL("../../src/logging.js", import.meta.url), "utf8");
const STORAGE_KEY = "tabtopiaDiagnosticLogLevel";

function createHarness(storedLevel) {
  const calls = [];
  const writes = [];
  let storageListener = null;
  const fakeConsole = Object.fromEntries(
    ["debug", "info", "warn", "error"].map(level => [
      level,
      (...args) => calls.push({ level, args })
    ])
  );
  const chrome = {
    storage: {
      local: {
        get(key, callback) {
          assert.equal(key, STORAGE_KEY);
          callback(storedLevel === undefined ? {} : { [STORAGE_KEY]: storedLevel });
        },
        set(update, callback) {
          writes.push({ type: "set", update });
          callback?.();
        },
        remove(key, callback) {
          writes.push({ type: "remove", key });
          callback?.();
        }
      },
      onChanged: {
        addListener(listener) {
          storageListener = listener;
        }
      }
    }
  };
  const context = vm.createContext({ chrome, console: fakeConsole });
  vm.runInContext(LOGGER_SOURCE, context, { filename: "src/logging.js" });
  return {
    calls,
    logger: context.TabtopiaLogger,
    notifyStorage(changes, areaName = "local") {
      storageListener(changes, areaName);
    },
    writes
  };
}

test("production default emits no browsing-derived arguments at any level", () => {
  const { calls, logger } = createHarness();
  const privateRecord = {
    title: "Private research title",
    url: "https://private.example/sensitive-path"
  };

  logger.debug("tab update", privateRecord);
  logger.info("page title", privateRecord.title);
  logger.warn("navigation warning", privateRecord.url);
  logger.error("capture failed", privateRecord);

  assert.equal(logger.getLevel(), "off");
  assert.deepEqual(calls, []);
});

test("an explicit stored level enables only that level and higher severity", () => {
  const { calls, logger } = createHarness("warn");

  logger.debug("hidden debug");
  logger.info("hidden info");
  logger.warn("visible warning", { title: "opted-in title" });
  logger.error("visible error");

  assert.equal(logger.getLevel(), "warn");
  assert.deepEqual(calls.map(call => call.level), ["warn", "error"]);
  assert.deepEqual(calls[0].args, ["visible warning", { title: "opted-in title" }]);
});

test("runtime changes and persisted changes are bounded to supported levels", async () => {
  const { calls, logger, notifyStorage, writes } = createHarness();

  await logger.setLevel("debug", { persist: true });
  logger.debug("enabled");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].type, "set");
  assert.equal(writes[0].update[STORAGE_KEY], "debug");
  assert.equal(calls.length, 1);

  notifyStorage({ [STORAGE_KEY]: { newValue: "not-a-level" } });
  logger.error("must stay hidden");
  assert.equal(logger.getLevel(), "off");
  assert.equal(calls.length, 1);

  assert.throws(() => logger.setLevel("verbose"), /Unsupported Tabtopia log level/);
  await logger.clearLevel({ persist: true });
  assert.deepEqual(writes.at(-1), { type: "remove", key: STORAGE_KEY });
});

async function javascriptFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(entry => {
    const entryPath = path.join(directory, entry.name);
    return entry.isDirectory() ? javascriptFiles(entryPath) : [entryPath];
  }));
  return nested.flat().filter(file => file.endsWith(".js"));
}

test("first-party runtime code routes direct console calls through the logger", async () => {
  const sourceRoot = path.resolve(new URL("../../src/", import.meta.url).pathname);
  const excluded = new Set([
    path.join(sourceRoot, "logging.js"),
    path.join(sourceRoot, "lib", "d3.min.js"),
    path.join(sourceRoot, "lib", "lunr.min.js")
  ]);
  const vendorRoot = path.join(sourceRoot, "vendor") + path.sep;
  const directConsoleCall = /console\.[A-Za-z_$][\w$]*\s*\(/;
  const offenders = [];

  for (const file of await javascriptFiles(sourceRoot)) {
    // Bundled third-party code keeps its upstream logging.
    if (excluded.has(file) || file.startsWith(vendorRoot)) continue;
    if (directConsoleCall.test(await readFile(file, "utf8"))) {
      offenders.push(path.relative(sourceRoot, file));
    }
  }

  assert.deepEqual(offenders, []);
});

function matchingBrace(source, openingIndex) {
  let depth = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;

  for (let index = openingIndex; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];

    if (lineComment) {
      if (character === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (character === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (character === "\\") {
        index += 1;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "/" && next === "/") {
      lineComment = true;
      index += 1;
      continue;
    }
    if (character === "/" && next === "*") {
      blockComment = true;
      index += 1;
      continue;
    }
    if (["\"", "'", "`"].includes(character)) {
      quote = character;
      continue;
    }
    if (character === "{") depth += 1;
    if (character === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

test("executeScript function bodies do not depend on extension-context logging globals", async () => {
  const sourceRoot = path.resolve(new URL("../../src/", import.meta.url).pathname);
  const offenders = [];

  for (const file of await javascriptFiles(sourceRoot)) {
    const source = await readFile(file, "utf8");
    let searchFrom = 0;
    while (true) {
      const callIndex = source.indexOf("chrome.scripting.executeScript", searchFrom);
      if (callIndex < 0) break;
      const openingBrace = source.indexOf("{", callIndex);
      const closingBrace = matchingBrace(source, openingBrace);
      assert.notEqual(closingBrace, -1, `unmatched executeScript options in ${file}`);
      const optionsSource = source.slice(openingBrace, closingBrace + 1);
      if (/\bfunc\s*:/.test(optionsSource) && /\bTabtopiaLogger\b/.test(optionsSource)) {
        offenders.push(path.relative(sourceRoot, file));
      }
      searchFrom = closingBrace + 1;
    }
  }

  assert.deepEqual(offenders, []);
});
