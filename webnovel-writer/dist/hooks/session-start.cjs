#!/usr/bin/env node
"use strict";

// src/hooks/session-start.ts
var import_node_child_process = require("node:child_process");
var import_node_path = require("node:path");
var truthy = (value) => ["1", "true", "yes", "on"].includes((value || "").trim().toLowerCase());
if (!truthy(process.env.WEBNOVEL_DISABLE_SESSION_STATUS_HOOK)) {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT || (0, import_node_path.resolve)((0, import_node_path.dirname)(process.argv[1] || ""), "..", "..");
  const workspace = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const result = (0, import_node_child_process.spawnSync)(process.execPath, [(0, import_node_path.join)(pluginRoot, "dist", "cli.cjs"), "--project-root", workspace, "project-status", "--format", "summary"], { encoding: "utf8", timeout: 4e3, windowsHide: true });
  const output = String(result.stdout || result.stderr || "").split(/\r?\n/).filter(Boolean).slice(0, 8).join("\n").slice(0, 1e3);
  if (output) process.stdout.write(`${output}
`);
}
