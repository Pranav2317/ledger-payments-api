// npm run check:invariants  -> exits non-zero if any ledger invariant fails (usable as a deploy gate)
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { checkInvariants } from '../src/ledger/invariants.js';

const db = openDatabase(loadConfig().databasePath);
migrate(db);
const report = checkInvariants(db);
for (const c of report.checks) {
  console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name.padEnd(32)} ${c.description}`);
  for (const v of c.violations) console.log(`        ${JSON.stringify(v)}`);
}
console.log(report.ok ? '\nAll invariants hold.' : '\nInvariant violations found.');
db.close();
process.exit(report.ok ? 0 : 1);
