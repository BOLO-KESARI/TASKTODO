// api/vault.js
// Knowledge Vault management: list docs, rename, re-categorize, get chunks, delete
//
// GET  /api/vault             — list all documents (summary)
// GET  /api/vault?docId=<id> — get chunks of a specific document
// PATCH /api/vault?docId=<id> — update title or category of a document (no re-embedding)
// DELETE /api/vault?docId=<id> — delete a document and all its chunks
//
// Auth: X-Todo-Password

'use strict';

const { authorizeVault, getDb, ensureNotes } = require('../lib/vault');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Todo-Password');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!authorizeVault(req, res, ['GET', 'PATCH', 'DELETE'])) return;

  const docId = String(req.query?.docId || '').trim();

  try {
    const db = getDb();
    await ensureNotes(db);
    // ── GET all docs ────────────────────────────────────────────────────────
    if (req.method === 'GET' && !docId) {
      const rows = await db`
        SELECT
          doc_id,
          MAX(doc_title)      AS title,
          MAX(category)       AS category,
          COUNT(*)::int       AS chunk_count,
          SUM(LENGTH(chunk_text))::int AS total_chars,
          MIN(created_at)     AS created_at
        FROM knowledge_vault
        GROUP BY doc_id
        ORDER BY MIN(created_at) DESC
      `;
      return res.status(200).json({ docs: rows });
    }

    // ── GET single doc chunks ───────────────────────────────────────────────
    if (req.method === 'GET' && docId) {
      const rows = await db`
        SELECT id, doc_title, chunk_index, chunk_text, created_at
        FROM knowledge_vault
        WHERE doc_id = ${docId}
        ORDER BY chunk_index ASC
      `;
      if (!rows.length) return res.status(404).json({ error: 'document not found' });
      return res.status(200).json({
        docId,
        title: rows[0].doc_title,
        chunks: rows
      });
    }

    if (!docId) return res.status(400).json({ error: 'docId required' });

    // ── PATCH — update title / category ────────────────────────────────────
    if (req.method === 'PATCH') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      const updates = {};
      if (body.title    && typeof body.title    === 'string') updates.doc_title = body.title.trim();
      if (body.category && typeof body.category === 'string') updates.category  = body.category.trim();

      if (!Object.keys(updates).length)
        return res.status(400).json({ error: 'provide title or category to update' });

      if (updates.doc_title) {
        await db`UPDATE knowledge_vault SET doc_title = ${updates.doc_title} WHERE doc_id = ${docId}`;
      }
      if (updates.category) {
        await db`UPDATE knowledge_vault SET category = ${updates.category} WHERE doc_id = ${docId}`;
      }

      return res.status(200).json({ ok: true, docId, ...updates });
    }

    // ── DELETE ──────────────────────────────────────────────────────────────
    if (req.method === 'DELETE') {
      const result = await db`DELETE FROM knowledge_vault WHERE doc_id = ${docId} RETURNING id`;
      if (!result.length) return res.status(404).json({ error: 'document not found' });
      return res.status(200).json({ ok: true, deleted: docId, chunksRemoved: result.length });
    }

    res.setHeader('Allow', 'GET, PATCH, DELETE, OPTIONS');
    return res.status(405).json({ error: 'method not allowed' });

  } catch (err) {
    console.error('[vault]', err.code || err.name);
    return res.status(500).json({ error: 'Could not load or update the vault notes.' });
  }
};
