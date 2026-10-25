/**
 * Used by apply-update.sh and the appliance console: `node server/dist/update-cli.js verify <file.nlu>`.
 * Prints the bundle info as JSON, or {"error": "..."} with exit code 1.
 */
import { verifyBundle } from './update.js';

const [cmd, file] = process.argv.slice(2);
if (cmd !== 'verify' || !file) {
  console.error('Usage: update-cli.js verify <file.nlu>');
  process.exit(2);
}
verifyBundle(file).then(
  (info) => { console.log(JSON.stringify(info)); },
  (e: Error) => { console.log(JSON.stringify({ error: e.message })); process.exit(1); },
);
