'use strict';

const { timingSafeEqual } = require('node:crypto');
const { neon } = require('@neondatabase/serverless');

function authorizeVault(req, res, methods) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Allow', methods.join(', '));
  if (!methods.includes(req.method)) {
    res.status(405).json({ error: 'Method not allowed.' });
    return false;
  }
  if (!process.env.TODO_PASSWORD || !process.env.DATABASE_URL) {
    res.status(503).json({ error: 'Set DATABASE_URL and TODO_PASSWORD on the server to enable your private vault.' });
    return false;
  }
  const password = Buffer.from(process.env.TODO_PASSWORD);
  const supplied = Buffer.from(String(req.headers['x-todo-password'] || ''));
  if (password.length === supplied.length && timingSafeEqual(password, supplied)) return true;
  res.status(401).json({ error: 'Unlock your task dashboard to access the vault.' });
  return false;
}

const getDb = () => neon(process.env.DATABASE_URL);
const readBody = req => typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
const PART_SIZE = 1024 * 1024;
const MAX_FILE_SIZE = 50 * PART_SIZE;
const MAX_SEARCH_TEXT = 100000;

async function ensureFiles(db) {
  await db`
    CREATE TABLE IF NOT EXISTS vault_files (
      id          uuid PRIMARY KEY,
      path        text NOT NULL,
      size        integer NOT NULL CHECK (size >= 0),
      media_type  text NOT NULL,
      created_at  bigint NOT NULL,
      saved_at    bigint,
      search_text text
    )
  `;
  await db`
    CREATE TABLE IF NOT EXISTS vault_file_parts (
      file_id     uuid NOT NULL REFERENCES vault_files(id) ON DELETE CASCADE,
      part        integer NOT NULL CHECK (part >= 0),
      data        bytea NOT NULL,
      PRIMARY KEY (file_id, part)
    )
  `;
}

async function ensureNotes(db) {
  await db`
    CREATE TABLE IF NOT EXISTS knowledge_vault (
      id          text PRIMARY KEY,
      doc_id      text NOT NULL,
      doc_title   text NOT NULL,
      category    text NOT NULL DEFAULT 'General',
      chunk_index integer NOT NULL DEFAULT 0,
      chunk_text  text NOT NULL,
      created_at  bigint NOT NULL
    )
  `;
  await db`CREATE INDEX IF NOT EXISTS knowledge_vault_doc_id_idx ON knowledge_vault (doc_id)`;
}

module.exports = { authorizeVault, getDb, readBody, ensureFiles, ensureNotes, PART_SIZE, MAX_FILE_SIZE, MAX_SEARCH_TEXT };
