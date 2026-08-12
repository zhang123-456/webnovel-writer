#!/usr/bin/env node
"use strict";

// src/hooks/guard-runtime-write.ts
var import_node_fs = require("node:fs");
var protectedParts = [".story-system/commits/", ".webnovel/index.db", ".webnovel/vectors.db", ".webnovel/memory_scratchpad.json", ".webnovel/projection_log.jsonl"];
var normalized = (value) => String(value || "").trim().replaceAll("\\", "/").toLowerCase();
var truthy = (value) => ["1", "true", "yes", "on"].includes((value || "").trim().toLowerCase());
var isProtected = (value) => protectedParts.some((part) => normalized(value).includes(part));
function deny(message) {
  process.stderr.write(`${JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny" }, systemMessage: message })}
`);
  process.exit(2);
}
if (!truthy(process.env.WEBNOVEL_DISABLE_RUNTIME_GUARD_HOOK)) {
  let payload = {};
  try {
    payload = JSON.parse((0, import_node_fs.readFileSync)(0, "utf8") || "{}");
  } catch {
  }
  const input = payload.tool_input || payload.toolInput || payload.input || {};
  const tool = normalized(payload.tool_name || payload.toolName || payload.tool);
  const command = normalized(input.command);
  if (tool === "bash" || command) {
    const safe = command.includes("cli.cjs") && ["chapter-commit", "projections retry", "projections replay"].some((marker) => command.includes(marker));
    const writes = /\b(>|out-file|set-content|add-content|copy-item|move-item|python|python3|node)\b/.test(command);
    if (!safe && (isProtected(command) && writes || command.includes("chapter_commit.py") && !command.includes("cli.cjs"))) {
      deny("webnovel-writer blocked a direct write or bypass command for Story System/read-model files. Use the TypeScript webnovel CLI runtime instead.");
    }
  } else if (isProtected(input.file_path || input.path || input.filename)) {
    deny("webnovel-writer blocked a direct edit to Story System/read-model files. Use runtime commands so commit/projection invariants stay consistent.");
  }
}
