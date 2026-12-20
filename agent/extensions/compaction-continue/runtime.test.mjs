import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const install = process.env.PI_MANAGED_INSTALL_ROOT ?? join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "install");
const modules = process.env.PI_NODE_MODULES ?? join(install, "releases", readFileSync(join(install, "current-version"), "utf8").trim(), "node_modules");
const { createJiti } = await import(join(modules, "jiti/lib/jiti.mjs"));
const aliases = {
  "@mariozechner/pi-coding-agent": join(modules, "@earendil-works/pi-coding-agent/dist/index.js"),
  "@mariozechner/pi-ai": join(modules, "@earendil-works/pi-coding-agent/dist/core/extensions/pi-ai-extension-view.js"),
  typebox: join(modules, "typebox/build/index.mjs"),
};
const jiti = createJiti(import.meta.url, { alias: aliases });
const module = await jiti.import(new URL("src/runtime.ts", import.meta.url).pathname);
const { registerCompactionContinue } = module;

function harness(settingsPath, settings) {
  const events = new Map(); const commands = new Map(); const nudges = [];
  const pi = {
    on(name, fn) { events.set(name, fn); return () => {}; },
    registerCommand(name, spec) { commands.set(name, spec); },
    registerTool(tool) { commands.set(`tool:${tool.name}`, tool); },
    registerMessageRenderer() {},
    getSettings() { return settings; },
    ctxToExtensionContext() {},
    sendMessage(message, options) { nudges.push({ message, options }); },
  };
  registerCompactionContinue(pi);
  const ctx = {
    ui: { setStatus() {}, notify() {}, theme: { fg: (_name, text) => text, muted: text => text } },
    cwd: "/repo",
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: { getBranch: () => [], getSessionFile: () => null, getEntry: () => undefined },
  };
  return { pi, events, commands, nudges, ctx };
}

test("watchdog defaults off, allows explicit recovery and clears it", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-watchdog-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settings.json");
  process.env.PI_CODING_AGENT_DIR = dir;
  const sandbox = path;
  const settings = {};
  const h = harness(path, settings);
  await h.events.get("session_start")({}, h.ctx);
  await h.events.get("turn_end")({ message: { role: "assistant", stopReason: "length" } }, h.ctx);
  await new Promise(resolve => setTimeout(resolve, 2050));
  assert.equal(h.nudges.length, 0, "off means no automatic turns");

  await h.commands.get("watchdog").handler("on", h.ctx);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).watchdog, true);
  assert.equal(h.commands.has("compaction-continue"), true);
  await h.commands.get("compaction-continue").handler("off", h.ctx);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).watchdog, false);

  settings.watchdog = true;
  const on = harness(path, settings);
  await on.events.get("session_start")({}, on.ctx);
  await on.events.get("session_compact")({ compactionEntry: { id: "c" } }, on.ctx);
  await on.events.get("turn_end")({ message: { role: "assistant", stopReason: "length" } }, on.ctx);
  await on.commands.get("watchdog").handler("off", on.ctx);
  await new Promise(resolve => setTimeout(resolve, 2050));
  assert.equal(on.nudges.length, 0, "off clears pending auto-continuation work");
  await on.commands.get("watchdog").handler("invalid", on.ctx);
  await on.events.get("session_shutdown")({}, on.ctx);
});
