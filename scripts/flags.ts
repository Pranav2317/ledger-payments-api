// npm run flags                       show flags
// npm run flags -- ledger_fees 10     roll ledger_fees out to 10% of new payments
// npm run flags -- ledger_fees 0      kill switch
import { loadConfig } from '../src/config.js';
import { all, openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { setRollout } from '../src/flags.js';

const db = openDatabase(loadConfig().databasePath);
migrate(db);
const [flag, percent] = process.argv.slice(2);
if (flag !== undefined) {
  setRollout(db, flag, Number(percent));
  console.log(`${flag} -> ${percent}%`);
}
for (const f of all<{ key: string; rollout_percent: number }>(db, 'SELECT key, rollout_percent FROM feature_flags ORDER BY key')) {
  console.log(`${f.key}: ${f.rollout_percent}%`);
}
db.close();
