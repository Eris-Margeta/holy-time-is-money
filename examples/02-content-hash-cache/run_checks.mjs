#!/usr/bin/env node
// A stand-in for a slow per-page test suite: every page costs 40 ms to check.
// usage: run_checks.mjs <pages dir> <cache dir>
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeCache } from "./page_cache.mjs";

const [pagesDir, cacheDir] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The check: a page must have a <title>. Its own source is part of the cache key.
async function check(path) {
  await sleep(40);
  return { ok: /<title>[^<]+<\/title>/.test(readFileSync(path, "utf8")) };
}

const cache = makeCache(cacheDir, {
  checkCode: readFileSync(fileURLToPath(import.meta.url)),
  toolVersions: { node: process.version },
});

let red = 0;
for (const name of readdirSync(pagesDir).sort()) {
  const path = join(pagesDir, name);
  let verdict = cache.get(path);
  if (!verdict) {
    verdict = await check(path);
    cache.put(path, verdict);
  }
  if (!verdict.ok) {
    red++;
    console.log(`RED ${name}: no <title>`);
  }
}
console.log(cache.report("page cache"));
process.exit(red === 0 ? 0 : 1);
