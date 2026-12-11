'use strict';

const { authorizeVault, getDb, readBody, ensureFiles, PART_SIZE, MAX_FILE_SIZE, MAX_SEARCH_TEXT } = require('../lib/vault');

const isId = id => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
const isPath = path => typeof path === 'string' && path.length <= 1024 &&
  !/[\\\x00-\x1f\x7f]/.test(path) &&
  path.split('/').every(segment => segment && segment !== '.' && segment !== '..');

async function uploadPart(db, req, res) {
  const { id, path, size, part, data, searchText, mediaType: requestedType } = readBody(req);
  if (!isId(id) || !isPath(path) || !Number.isInteger(size) || size < 0 || size > MAX_FILE_SIZE ||
      !Number.isInteger(part) || part < 0 || part >= Math.max(1, Math.ceil(size / PART_SIZE)) ||
      typeof data !== 'string' || data.length > Math.ceil(PART_SIZE / 3) * 4) {
    return res.status(400).json({ error: 'Invalid file path, size, or upload part.' });
  }

  const bytes = Buffer.from(data, 'base64');
  const expected = Math.min(PART_SIZE, size - part * PART_SIZE);
  if (bytes.length !== expected || bytes.toString('base64') !== data) {
    return res.status(400).json({ error: 'Upload part size or encoding did not match.' });
  }

  const candidate = String(requestedType || '');
  const mediaType = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(candidate) ? candidate.toLowerCase() : 'application/octet-stream';
  const now = Date.now();
  await db`
    INSERT INTO vault_files (id, path, size, media_type, created_at)
    VALUES (${id}, ${path}, ${size}, ${mediaType}, ${now})
    ON CONFLICT (id) DO NOTHING
  `;
  const [file] = await db`SELECT path, size, saved_at FROM vault_files WHERE id = ${id}`;
  if (!file || file.path !== path || file.size !== size) {
    return res.status(409).json({ error: 'This upload ID belongs to another file.' });
  }
  if (file.saved_at !== null) return res.status(200).json({ saved: true });

  await db`
    INSERT INTO vault_file_parts (file_id, part, data)
    SELECT id, ${part}, decode(${data}, 'base64')
    FROM vault_files WHERE id = ${id} AND saved_at IS NULL
    ON CONFLICT (file_id, part) DO NOTHING
  `;

  const parts = Math.max(1, Math.ceil(size / PART_SIZE));
  if (part !== parts - 1) return res.status(200).json({ saved: false });
  const text = typeof searchText === 'string' ? searchText.slice(0, MAX_SEARCH_TEXT).replaceAll('\0', '').trim() : '';
  const published = await db`
    UPDATE vault_files
    SET saved_at = ${now}, search_text = ${text || null}
    WHERE id = ${id} AND saved_at IS NULL
      AND (SELECT COUNT(*) FROM vault_file_parts WHERE file_id = ${id}) = ${parts}
    RETURNING id
  `;
  if (published.length) return res.status(200).json({ saved: true });
  const [current] = await db`SELECT saved_at FROM vault_files WHERE id = ${id}`;
  if (current?.saved_at != null) return res.status(200).json({ saved: true });
  return res.status(409).json({ error: 'The file upload is missing parts. Upload the file again.' });
}

module.exports = async function handler(req, res) {
  if (!authorizeVault(req, res, ['GET', 'PUT', 'DELETE'])) return;
  const id = String(req.query?.id || '');
  try {
    const db = getDb();
    await ensureFiles(db);
    if (req.method === 'PUT') return await uploadPart(db, req, res);
    if (req.method === 'GET' && !id) {
      const query = String(req.query?.q || '').trim().slice(0, 200);
      const files = await db`
        SELECT id, path, size, media_type, saved_at, search_text IS NOT NULL AS searchable
        FROM vault_files
        WHERE saved_at IS NOT NULL AND (
          strpos(lower(path), lower(${query})) > 0 OR strpos(lower(search_text), lower(${query})) > 0
        )
        ORDER BY path, saved_at DESC
      `;
      return res.status(200).json({ files });
    }
    if (!isId(id)) return res.status(400).json({ error: 'Invalid file ID.' });
    if (req.method === 'DELETE') {
      const rows = await db`DELETE FROM vault_files WHERE id = ${id} RETURNING id`;
      return rows.length ? res.status(200).json({ deleted: id }) : res.status(404).json({ error: 'File not found.' });
    }
    const part = Number(req.query?.part);
    if (!Number.isInteger(part) || part < 0 || part >= MAX_FILE_SIZE / PART_SIZE) {
      return res.status(400).json({ error: 'Invalid part number.' });
    }
    const [row] = await db`
      SELECT encode(p.data, 'base64') AS data
      FROM vault_file_parts p JOIN vault_files f ON f.id = p.file_id
      WHERE p.file_id = ${id} AND p.part = ${part} AND f.saved_at IS NOT NULL
    `;
    if (!row) return res.status(404).json({ error: 'File part not found.' });
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.status(200).send(Buffer.from(row.data, 'base64'));
  } catch (err) {
    if (err instanceof SyntaxError) return res.status(400).json({ error: 'Invalid JSON request.' });
    console.error('[vault-files]', err.code || err.name);
    return res.status(500).json({ error: 'Vault storage is unavailable. Try again.' });
  }
};
