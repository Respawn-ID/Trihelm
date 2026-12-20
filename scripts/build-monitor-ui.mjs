#!/usr/bin/env node
// Bundles ui-src/monitor/ into a single, self-contained, zero-runtime-dependency
// MCP App HTML document at server/ui/monitor.html (strict default-src 'none' CSP safe).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const uiDir = path.join(repoRoot, "ui-src", "monitor");
const outDir = path.join(repoRoot, "server", "ui");
const outFile = path.join(outDir, "monitor.html");

const esbuildEntry = path.join(uiDir, "node_modules", "esbuild", "lib", "main.js");
if (!fs.existsSync(esbuildEntry)) {
  console.error(
    `[build-monitor-ui] esbuild not found at ${esbuildEntry}.\n` +
      `Run: cd ui-src/monitor && npm install`,
  );
  process.exit(1);
}

const esbuild = await import(pathToFileURL(esbuildEntry).href);

// 1. Bundle & minify JS (includes @modelcontextprotocol/ext-apps SDK)
const jsResult = await esbuild.build({
  entryPoints: [path.join(uiDir, "src", "main.js")],
  bundle: true,
  minify: true,
  treeShaking: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  legalComments: "none",
  write: false,
  logLevel: "warning",
});

const rawJs = jsResult.outputFiles[0].text;
// Prevent any embedded "</script" literal from prematurely closing the inline script tag
const safeJs = rawJs.replace(/<\/script/gi, "<\\/script");

// 2. Minify CSS
const rawCss = fs.readFileSync(path.join(uiDir, "src", "styles.css"), "utf8");
const cssResult = await esbuild.transform(rawCss, {
  loader: "css",
  minify: true,
  legalComments: "none",
});
const safeCss = cssResult.code.trim().replace(/<\/style/gi, "<\\/style");

// 3. Assemble single self-contained HTML artifact
const html =
  `<!doctype html>` +
  `<html lang="en"><head>` +
  `<meta charset="utf-8">` +
  `<meta name="viewport" content="width=device-width,initial-scale=1">` +
  `<title>Trihelm Live Monitor</title>` +
  `<style>${safeCss}</style>` +
  `</head><body>` +
  `<div id="root"></div>` +
  `<script>${safeJs}</script>` +
  `</body></html>\n`;

// 4. Static CSP sanity verification (no external asset tags or CSS imports)
const forbidden = [
  /<script[^>]+src=/i,
  /<link[^>]+href=/i,
  /@import\s+/i,
  /url\(\s*['"]?https?:/i,
];
for (const re of forbidden) {
  if (re.test(html)) {
    console.error(`[build-monitor-ui] CSP violation detected matching ${re}`);
    process.exit(1);
  }
}

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(outFile, html, "utf8");

const bytes = Buffer.byteLength(html, "utf8");
const gzBytes = zlib.gzipSync(html).length;
const kb = (bytes / 1024).toFixed(1);
const gzKb = (gzBytes / 1024).toFixed(1);
console.log(
  `[build-monitor-ui] Built ${path.relative(repoRoot, outFile)} ` +
    `(${kb} KB raw, ${gzKb} KB gzipped; JS ${(Buffer.byteLength(safeJs) / 1024).toFixed(1)} KB, ` +
    `CSS ${(Buffer.byteLength(safeCss) / 1024).toFixed(1)} KB)`,
);
