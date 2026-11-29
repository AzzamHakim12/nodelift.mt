#!/usr/bin/env node
// Part of `npm test`: fails on a high or critical advisory in the packages the app ships with (dev tools excluded).
// Without registry access (an offline lab) it warns and lets the tests run.
import { spawnSync } from 'node:child_process';

const r = spawnSync('npm', ['audit', '--omit=dev', '--json'], { encoding: 'utf8', shell: process.platform === 'win32' });
let report;
try { report = JSON.parse(r.stdout); } catch { report = null; }
if (!report?.metadata) {
  console.warn(`audit: skipped, the npm registry could not be asked (${(report?.error?.summary ?? r.stderr ?? '').trim().split('\n')[0] || 'no answer'}).`);
  process.exit(0);
}
const v = report.metadata.vulnerabilities;
for (const [name, x] of Object.entries(report.vulnerabilities ?? {})) console.log(`audit: ${x.severity.padEnd(8)} ${name} ${x.range}`);
if (v.high + v.critical > 0) {
  console.error(`audit: ${v.critical} critical and ${v.high} high advisories in shipped packages. Update them before a release.`);
  process.exit(1);
}
console.log(`audit: no high or critical advisories in shipped packages${v.moderate + v.low ? ` (${v.moderate} moderate, ${v.low} low)` : ''}.`);
