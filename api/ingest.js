'use strict';

const { randomUUID } = require('node:crypto');
const { authorizeVault, getDb, readBody, ensureNotes } = require('../lib/vault');

module.exports = async function handler(req, res) {
  if (!authorizeVault(req, res, ['GET', 'POST', 'DELETE'])) return;
  try {
    const db = getDb();
    await ensureNotes(db);
    if (req.method === 'GET') {
      const docs = await db`
        SELECT doc_id, MAX(doc_title) AS title, MAX(category) AS category,
               COUNT(*)::int AS chunk_count, MIN(created_at) AS created_at
        FROM knowledge_vault GROUP BY doc_id ORDER BY MIN(created_at) DESC
      `;
      return res.status(200).json({ docs });
    }
    if (req.method === 'DELETE') {
      const docId = String(req.query?.docId || '').trim();
      if (!docId) return res.status(400).json({ error: 'docId query parameter is required.' });
      await db`DELETE FROM knowledge_vault WHERE doc_id = ${docId}`;
      return res.status(200).json({ ok: true, deleted: docId });
    }

    const body = readBody(req);
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const text = typeof body.text === 'string' ? body.text.replaceAll('\0', '').trim() : '';
    const category = typeof body.category === 'string' ? body.category.trim().slice(0, 120) || 'General' : 'General';
    const docId = typeof body.docId === 'string' && body.docId.trim() ? body.docId.trim().slice(0, 200) : randomUUID();
    if (!title || !text || text.length < 10 || text.length > 500000) {
      return res.status(400).json({ error: 'Enter a title and 10 to 500,000 characters of text.' });
    }
    const chunks = [];
    for (let offset = 0; offset < text.length; offset += 1440) {
      chunks.push(text.slice(offset, offset + 1800));
      if (offset + 1800 >= text.length) break;
    }
    const version = randomUUID();
    const now = Date.now();
    await db.transaction([
      db`DELETE FROM knowledge_vault WHERE doc_id = ${docId}`,
      db`
        INSERT INTO knowledge_vault (id, doc_id, doc_title, category, chunk_index, chunk_text, created_at)
        SELECT ${version}::text || '-' || ord::text, ${docId}, ${title.slice(0, 120)}, ${category}, ord - 1, chunk, ${now}
        FROM jsonb_array_elements_text(${JSON.stringify(chunks)}::jsonb) WITH ORDINALITY AS t(chunk, ord)
      `
    ]);
    return res.status(200).json({ ok: true, docId, title: title.slice(0, 120), chunks: chunks.length });
  } catch (err) {
    if (err instanceof SyntaxError) return res.status(400).json({ error: 'Invalid JSON request.' });
    console.error('[ingest]', err.code || err.name);
    return res.status(500).json({ error: 'Could not save or load the note.' });
  }
};
