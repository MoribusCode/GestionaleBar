// Converte un database con i listini separati per sotto-categoria (es. "Bar_2") nel sistema
// "Disponibile in". Uso, dalla cartella Backend:
//
//   node scripts/converti-bar2.js [percorso/bar.db] [--elimina-vuote]
//
// Senza percorso usa Database/bar.db. Prima di modificare crea un backup accanto al file.
// --elimina-vuote cancella anche le sotto-categorie rimaste senza prodotti (es. "Bar_2").

const fs = require('fs');
const path = require('path');
const util = require('util');
const sqlite3 = require('sqlite3');
const migrateBarItems = require('../Database/migrateBarItems');

const args = process.argv.slice(2);
const deleteEmpty = args.includes('--elimina-vuote');
const unknown = args.filter((a) => a.startsWith('--') && a !== '--elimina-vuote');
const dbPath = path.resolve(args.find((a) => !a.startsWith('--')) || path.join(__dirname, '../Database/bar.db'));

// prodotti visibili da ogni bar: con la vecchia regola per categorie, oppure da bar_items
const OLD_VISIBILITY = `
  SELECT DISTINCT b.id AS bar_id, i.id AS item_id FROM bar b, json_each(b.categories) c, items i
  WHERE lower(i.category) LIKE lower(c.value) || '%' ORDER BY 1, 2`;
const NEW_VISIBILITY = 'SELECT bar_id, item_id FROM bar_items ORDER BY bar_id, item_id';

// sotto-categorie (nome "Madre_qualcosa") che nessun prodotto e nessun utente usa più
const EMPTY_SUBCATEGORIES = `
  SELECT c.id, c.name FROM categories c
  WHERE EXISTS (SELECT 1 FROM categories p WHERE lower(c.name) LIKE lower(p.name) || '\\_%' ESCAPE '\\')
    AND NOT EXISTS (SELECT 1 FROM items i WHERE lower(i.category) = lower(c.name))
    AND NOT EXISTS (SELECT 1 FROM users u, json_each(u.categories) j WHERE lower(j.value) = lower(c.name))`;

function printSummary(title, visibility, categories) {
  const perBar = {};
  visibility.forEach((row) => { perBar[row.bar_id] = (perBar[row.bar_id] || 0) + 1; });

  console.log(`\n${title}`);
  console.log('  Prodotti per bar:', Object.entries(perBar).map(([id, n]) => `Bar ${id}: ${n}`).join(', ') || 'nessuno');
  console.log('  Prodotti per categoria:', categories.map((c) => `${c.category}: ${c.n}`).join(', '));
}

async function main() {
  if (unknown.length) throw new Error(`Opzione sconosciuta: ${unknown.join(', ')}`);
  if (!fs.existsSync(dbPath)) throw new Error(`Database non trovato: ${dbPath}`);

  const db = await new Promise((resolve, reject) => {
    const connection = new sqlite3.Database(dbPath, sqlite3.OPEN_READWRITE, (err) => (err ? reject(err) : resolve(connection)));
  });
  const all = util.promisify(db.all.bind(db));
  const run = util.promisify(db.run.bind(db));
  const categoryCounts = () => all('SELECT category, COUNT(*) AS n FROM items GROUP BY category ORDER BY category');

  try {
    db.configure('busyTimeout', 5000); // il server potrebbe essere acceso
    await run('PRAGMA foreign_keys = ON');

    const converted = (await all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bar_items'")).length > 0;
    const toDelete = deleteEmpty && converted ? await all(EMPTY_SUBCATEGORIES) : [];

    console.log(`Database: ${dbPath}`);
    if (converted && !toDelete.length) {
      console.log('Già convertito, niente da fare.');
      printSummary('Situazione attuale', await all(NEW_VISIBILITY), await categoryCounts());
      return;
    }

    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const backupPath = `${dbPath}.backup-${stamp}`;
    await run('VACUUM INTO ?', [backupPath]);
    console.log(`Backup: ${backupPath}`);

    const before = await all(converted ? NEW_VISIBILITY : OLD_VISIBILITY);
    printSummary('Prima', before, await categoryCounts());

    await new Promise((resolve, reject) => migrateBarItems(db, (err) => (err ? reject(err) : resolve())));

    if (deleteEmpty) {
      for (const category of await all(EMPTY_SUBCATEGORIES)) {
        await run('DELETE FROM categories WHERE id = ?', [category.id]);
        console.log(`\nEliminata la categoria vuota "${category.name}"`);
      }
    }

    const after = await all(NEW_VISIBILITY);
    printSummary('Dopo', after, await categoryCounts());

    if (JSON.stringify(before) !== JSON.stringify(after)) {
      throw new Error(`La disponibilità per bar è cambiata: ripristina il backup ${backupPath}`);
    }
    console.log('\nOK: ogni bar vede gli stessi prodotti di prima.');
  } finally {
    await new Promise((resolve) => db.close(resolve));
  }
}

main().catch((err) => {
  console.error('Errore:', err.message);
  process.exitCode = 1;
});
