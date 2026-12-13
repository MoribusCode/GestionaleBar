// Disponibilità dei prodotti per bar. Alla prima creazione di bar_items ogni bar riceve quello che
// vedeva con la vecchia scelta per categorie (bar.categories), poi le sotto-categorie usate per
// separare i listini (es. "Bar_2") tornano nella categoria madre. Tutto in un'unica transazione.
// Se bar_items esiste già non tocca nulla. Usata all'avvio del server e da scripts/converti-bar2.js.

const parentOf = (column) => `(SELECT p.name FROM categories p
  WHERE lower(${column}) LIKE lower(p.name) || '\\_%' ESCAPE '\\'
  ORDER BY length(p.name) LIMIT 1)`;

const MIGRATION_SQL = `
  BEGIN;
  CREATE TABLE bar_items (
    bar_id INTEGER NOT NULL REFERENCES bar(id) ON DELETE CASCADE,
    item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    PRIMARY KEY (bar_id, item_id)
  );
  INSERT INTO bar_items (bar_id, item_id)
    SELECT DISTINCT b.id, i.id FROM bar b, json_each(b.categories) c, items i
    WHERE lower(i.category) LIKE lower(c.value) || '%';
  UPDATE items SET category = ${parentOf('items.category')}
    WHERE ${parentOf('items.category')} IS NOT NULL;
  UPDATE users SET categories = (
    SELECT json_group_array(DISTINCT coalesce(${parentOf('j.value')}, j.value))
    FROM json_each(users.categories) j
  );
  COMMIT;
`;

// done(err, converted): converted è false se il database era già nel nuovo formato
function migrateBarItems(db, done) {
  db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bar_items'", (err, row) => {
    if (err) return done(err, false);
    if (row) return done(null, false);

    db.exec(MIGRATION_SQL, (err) => {
      if (!err) return done(null, true);
      db.run('ROLLBACK', () => done(err, false));
    });
  });
}

module.exports = migrateBarItems;
