#!/usr/bin/env node
// Repo rules a type checker can't see. Each failure names what to use instead.
// Run `npm run check:rules`; `--update` lowers the baselines after a cleanup.
//
// An exception goes on the offending line:
//   /* rule-exception: <rule> | <reason> | expires YYYY-MM-DD | approved by <name> */
// An expired or incomplete exception fails.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const baselinePath = join(root, "scripts/check-rules.baseline.json");

function walk(dir, keep) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : walk(path, keep);
    return keep(path) ? [path] : [];
  });
}

const EXCEPTION = /rule-exception:\s*([\w-]+)\s*\|([^|]+)\|\s*expires (\d{4}-\d{2}-\d{2})\s*\|\s*approved by ([^*|]+?)\s*\*\//;

/** @returns {{ kind: "none" } | { kind: "valid" } | { kind: "invalid", error: string }} */
function exceptionFor(line, rule, today) {
  if (!line.includes("rule-exception:")) return { kind: "none" };
  const match = EXCEPTION.exec(line);
  if (!match) return { kind: "invalid", error: "malformed rule-exception (needs: rule | reason | expires YYYY-MM-DD | approved by <name>)" };
  if (match[1] !== rule) return { kind: "none" };
  if (!match[2].trim() || !match[4].trim()) return { kind: "invalid", error: "rule-exception needs a reason and an approver" };
  if (match[3] < today) return { kind: "invalid", error: `rule-exception expired on ${match[3]}` };
  return { kind: "valid" };
}

const COLOR = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|lab|lch)\(|\b(?:white|black)\b/;
const SHADOW_PROPERTY = /^(?:box-shadow|text-shadow|filter|-webkit-filter)$/;

export function literalColors(path, text) {
  const isThemeSource = relative(root, path) === "src/App.css";
  const hits = [];
  text.split("\n").forEach((line, index) => {
    const code = line.replace(/\/\*.*?\*\//g, "");
    for (const [, property, value] of code.matchAll(/([-\w]+)\s*:\s*([^;{}]+)/g)) {
      if (SHADOW_PROPERTY.test(property) || !COLOR.test(value)) continue;
      if (isThemeSource && property.startsWith("--color-")) continue;
      hits.push({ line: index + 1, text: line.trim() });
    }
  });
  return hits;
}

/**
 * The manager's own serialize drops backslash escapes. TipTap
 * exposes the same manager as `editor.markdown` and its raw serializer as
 * `editor.getMarkdown()`, so those spellings count too.
 */
const RAW_SERIALIZE = /\b(?:manager|markdown)\??\.serialize\b|\.getMarkdown\??\.?\(/;

export function directSerialize(path, text) {
  if (relative(root, path) === "src/lib/agent/documentTools.ts") return [];
  const hits = [];
  text.split("\n").forEach((line, index) => {
    if (RAW_SERIALIZE.test(line)) {
      hits.push({ line: index + 1, text: line.trim() });
    }
  });
  return hits;
}

const RULES = [
  {
    name: "agent-avatar",
    files: (path) => /\.(tsx|css)$/.test(path) && !path.endsWith(".test.tsx"),
    find: (_, text) => text.split("\n").flatMap((line, index) =>
      /AgentFace|AgentAvatar|agent-face|agent-avatar|gsd-robot\.png/.test(line)
        ? [{ line: index + 1, text: line.trim() }] : []),
    fix: "Use AgentIcon for the panel toggle. Keep the editor and agent panel free of avatars.",
  },
  {
    name: "theme-color",
    files: (path) => path.endsWith(".css"),
    find: literalColors,
    fix: "Use a theme token instead: var(--color-bg | -bg-secondary | -bg-muted | -text | -text-muted | -text-inverse | -border | -accent | -syntax-*), defined in src/App.css :root/.dark and set per preset by src/context/ThemeContext.tsx. Shadows may use black.",
  },
  {
    name: "markdown-serialize",
    files: (path) => /\.(ts|tsx)$/.test(path) && !/\.test\.tsx?$/.test(path),
    find: directSerialize,
    fix: "Call serializeDocument(editor) or serializeMarkdownJson(json) from src/lib/agent/documentTools.ts; the manager's serialize drops backslash escapes.",
  },
];

if (import.meta.url === `file://${process.argv[1]}`) main();

function main() {
  const update = process.argv.includes("--update");
  const baseline = update ? {} : JSON.parse(readFileSync(baselinePath, "utf8"));
  const today = new Date().toISOString().slice(0, 10);
  const counts = {};
  const failures = [];

  for (const rule of RULES) {
    counts[rule.name] = {};
    for (const path of walk(join(root, "src"), rule.files)) {
      const text = readFileSync(path, "utf8");
      const lines = text.split("\n");
      const file = relative(root, path);
      const hits = rule.find(path, text).filter((hit) => {
        const exception = exceptionFor(lines[hit.line - 1], rule.name, today);
        if (exception.kind === "invalid") failures.push(`${file}:${hit.line} [${rule.name}] ${exception.error}`);
        return exception.kind !== "valid";
      });
      if (!hits.length) continue;
      counts[rule.name][file] = hits.length;
      const allowed = baseline[rule.name]?.[file] ?? 0;
      if (!update && hits.length > allowed) {
        const shown = hits.map((hit) => `    ${file}:${hit.line}  ${hit.text}`).join("\n");
        failures.push(
          `${file} [${rule.name}] ${hits.length} found, ${allowed} allowed by the baseline.\n  ${rule.fix}\n${shown}`,
        );
      }
    }
  }

  if (update) {
    writeFileSync(baselinePath, `${JSON.stringify(counts, null, 2)}\n`);
    console.log(`Wrote ${relative(root, baselinePath)}.`);
  } else if (failures.length) {
    console.error(failures.join("\n\n"));
    console.error(`\n${failures.length} rule failure(s). New code may not add to a baseline; see scripts/check-rules.mjs.`);
    process.exit(1);
  } else {
    console.log("Repo rules pass.");
  }
}
