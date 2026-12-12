// npm run migrate            apply pending migrations
// npm run migrate:status     list applied / pending
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { migrate, migrationStatus } from '../src/db/migrate.js';

const db = openDatabase(loadConfig().databasePath);
if (process.argv[2] === 'status') {
  for (const m of migrationStatus(db)) {
    console.log(`${String(m.id).padStart(3, '0')}  ${m.applied ? 'applied' : 'PENDING'}  ${m.name}`);
  }
} else {
  const applied = migrate(db);
  console.log(applied.length ? `applied migrations: ${applied.join(', ')}` : 'schema is up to date');
}
db.close();
