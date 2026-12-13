const db = require('../Database/database');
const util = require('util');

const dbRun = util.promisify(db.run).bind(db);
const dbAll = util.promisify(db.all).bind(db);
const dbGet = util.promisify(db.get).bind(db);

// dbRun che restituisce lastID (util.promisify perde il "this" del callback di sqlite3, serve per l'id appena creato)
function dbRunWithResult(sql, params) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) return reject(err);
            resolve({ lastID: this.lastID, changes: this.changes });
        });
    });
}

// colonne pubbliche degli items: niente image_data (il blob), solo un flag has_image per sapere se
// vale la pena chiamare /item-image/:id
const ITEM_COLUMNS = `
    id, name, price, category, note, minimum_stock, practical_unit,
    item_sale, item_purchase, item_favorite, (image_data IS NOT NULL) AS has_image
`;

const AVAILABLE_IN_BAR = 'id IN (SELECT item_id FROM bar_items WHERE bar_id = ?)';

async function setItemBars(itemId, barIds) {
    await dbRun('DELETE FROM bar_items WHERE item_id = ?', [itemId]);
    if (barIds.length === 0) return;
    await dbRun(
        `INSERT INTO bar_items (bar_id, item_id) SELECT id, ? FROM bar WHERE id IN (${barIds.map(() => '?').join(', ')})`,
        [itemId, ...barIds]
    );
}

module.exports = function (fastify, opts, done) {

    // GET - endpoint per fetchare gli item dal db: tutti se admin, solo quelli disponibili nel proprio bar altrimenti
    fastify.get("/get-items",
        { preHandler: fastify.authorize([]) }, async (request, reply) => {
            try {
                if (request.user.role === 'admin') {
                    const rows = await dbAll(`SELECT ${ITEM_COLUMNS},
                        (SELECT json_group_array(bar_id) FROM bar_items WHERE item_id = items.id) AS bar_ids
                        FROM items`);
                    const items = rows.map(row => ({ ...row, bar_ids: JSON.parse(row.bar_ids) }));
                    return { items };
                }

                const items = await dbAll(
                    `SELECT ${ITEM_COLUMNS} FROM items WHERE ${AVAILABLE_IN_BAR}`,
                    [request.user.bar_id]
                );
                return { items };

            } catch (err) {
                console.error("Errore durante il recupero degli articoli:", err.message);
                return reply.status(500).send({ error: err.message });
            }
        });

    // GET - endpoint per fetchare tutti gli item dal db nel catalogo (solo quelli in vendita)
    fastify.get("/get-items-catalog", { preHandler: fastify.authorize([]) }, async (request, reply) => {
        try {
            if (request.user.role === 'admin') {
                const items = await dbAll(`SELECT ${ITEM_COLUMNS} FROM items WHERE item_sale = 1`);
                return { items };
            }

            const items = await dbAll(
                `SELECT ${ITEM_COLUMNS} FROM items WHERE ${AVAILABLE_IN_BAR} AND item_sale = 1`,
                [request.user.bar_id]
            );
            return { items };

        } catch (err) {
            console.error("Errore durante il recupero degli articoli:", err.message);
            return reply.status(500).send({ error: err.message });
        }
    });

    
    // GET - restituisce l'immagine (blob) di un articolo, con cache lato browser
    fastify.get('/item-image/:id', { preHandler: fastify.authorize([]) }, async (request, reply) => {
        try {
            const { id } = request.params;
            const row = await dbGet('SELECT image_data, image_mime_type FROM items WHERE id = ?', [id]);

            if (!row || !row.image_data) {
                return reply.code(404).send();
            }

            if(!row.image_mime_type) {
                return reply.code(404).send();
            }

            reply.header('Cache-Control', 'public, max-age=86400'); //molto importante: cache lato browser 
            reply.type(row.image_mime_type);
            return reply.send(row.image_data);
        } catch (err) {
            return reply.status(500).send({ error: err.message });
        }
    });

    // POST (only admin) - carica/sostituisce l'immagine di un articolo
    fastify.post('/item-image/:id', { preHandler: fastify.authorize(['admin']) }, async (request, reply) => {
        try {
            const { id } = request.params;
            const file = await request.file();

            if (!file) {
                return reply.code(400).send({ error: 'Nessun file ricevuto' });
            }

            const buffer = await file.toBuffer();
            await dbRun('UPDATE items SET image_data = ?, image_mime_type = ? WHERE id = ?', [buffer, file.mimetype, id]);

            reply.code(200).send({ message: 'Immagine caricata con successo' });
        } catch (err) {
            console.error('Errore upload immagine articolo:', err.message);
            reply.code(500).send({ error: err.message });
        }
    });

    // POST (only admin) - endpoint per aggiungere un item
    fastify.post('/add-item',
        { preHandler: fastify.authorize(['admin']) }, async (request, reply) => {
            try {
                const { name, price, category, note, min_stock, practical_unit, flag_sale, flag_purchase, flag_favorite, bar_ids } = request.body;

                const result = await dbRunWithResult(`INSERT INTO items
                (name, price, category, note, minimum_stock, practical_unit, item_sale, item_purchase, item_favorite)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [name, price, category, note, min_stock, practical_unit, flag_sale, flag_purchase, flag_favorite]
                );

                // senza indicazioni un articolo nuovo è disponibile in tutti i bar
                const barIds = Array.isArray(bar_ids) ? bar_ids : (await dbAll('SELECT id FROM bar')).map(bar => bar.id);
                await setItemBars(result.lastID, barIds);

                reply.code(201).send({ message: "articolo creato con successo", id: result.lastID });

            } catch (err) {
                reply.code(500).send({ message: err.message });
            }
        });

    // PATCH (only admin) - endpoint per aggiornare parzialmente un item
    fastify.patch('/update-item/:id',
        { preHandler: fastify.authorize(['admin']) }, async (request, reply) => {
            try {
                const { id } = request.params;
                const data = request.body;

                // mappo gli oggetti (dizionario)
                const fieldMap = {
                    name: 'name',
                    price: 'price',
                    category: 'category',
                    note: 'note',
                    min_stock: 'minimum_stock',
                    practical_unit: 'practical_unit',
                    flag_sale: 'item_sale',
                    flag_purchase: 'item_purchase',
                    flag_favorite: 'item_favorite'
                };

                const updateFields = [];
                const values = [];

                for (const [key, value] of Object.entries(data)) {

                    if (fieldMap[key] && value !== undefined) {
                        updateFields.push(`${fieldMap[key]} = ?`),
                            values.push(value);
                    }
                }

                const hasBarIds = Array.isArray(data.bar_ids);

                if (updateFields.length === 0 && !hasBarIds) {
                    return reply.code(400).send({ message: "No valid field to update" });
                }

                if (updateFields.length > 0) {
                    values.push(id);

                    // mando la query
                    await dbRun(`UPDATE items SET ${updateFields.join(', ')} WHERE id = ?`, values);
                }

                if (hasBarIds) await setItemBars(id, data.bar_ids);

                reply.code(200).send({ message: "Articolo aggiornato con successo" });

            } catch (err) {
                console.error("ERRORE CRUD /update-item: ", err);
                reply.code(500).send({ message: err.message });
            }
        });

    // DELETE (only admin) - endpoint che mi permette di eliminare un item 
    fastify.delete('/delete-item/:id',
        { preHandler: fastify.authorize(['admin']) }, async (request, reply) => {
            try {
                const { id } = request.params;
                await dbRun('DELETE FROM items WHERE id = ?', [id]);

            } catch (err) {
                reply.code(500).send({ error: err.message });
            }
        });

    done();
}