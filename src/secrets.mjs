import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function newToken(prefix) {
  return `wb_${prefix}_${crypto.randomBytes(24).toString('base64url')}`;
}

export function secretsPathFor(dataDir) {
  return path.join(dataDir, 'secrets.json');
}

export function readSecrets(dataDir) {
  const p = secretsPathFor(dataDir);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

/**
 * Create or repair data/secrets.json and keep the hashes stored in SQLite in sync.
 * Agent tokens are only ever persisted in this local, gitignored file.
 */
export function ensureSecrets(dataDir, db) {
  fs.mkdirSync(dataDir, { recursive: true });
  const p = secretsPathFor(dataDir);
  let secrets = null;
  if (fs.existsSync(p)) {
    try { secrets = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { secrets = null; }
  }
  if (!secrets) secrets = {};
  if (!secrets.agents || typeof secrets.agents !== 'object') secrets.agents = {};
  let changed = false;
  if (!secrets.humanToken) {
    secrets.humanToken = newToken('human');
    changed = true;
  }
  if (!secrets.createdAt) {
    secrets.createdAt = new Date().toISOString();
    changed = true;
  }
  const update = db.prepare('UPDATE agents SET token_hash = ? WHERE id = ?');
  // Token owners are read from the agents table, not from a hardcoded actor list:
  // members added later must get their own MCP token on the next ensureSecrets call.
  const members = db.prepare(`SELECT id, kind FROM agents WHERE kind IN ('human','agent')
    ORDER BY CASE kind WHEN 'human' THEN 0 ELSE 1 END, rowid`).all();
  for (const a of members) {
    const prefix = a.kind === 'human' ? 'human' : a.id;
    if (a.kind === 'human') {
      if (!secrets.humanToken) { secrets.humanToken = newToken(prefix); changed = true; }
      update.run(sha256Hex(secrets.humanToken), a.id);
    } else {
      if (!secrets.agents[a.id]) { secrets.agents[a.id] = newToken(prefix); changed = true; }
      update.run(sha256Hex(secrets.agents[a.id]), a.id);
    }
  }
  if (changed || !fs.existsSync(p)) {
    fs.writeFileSync(p, JSON.stringify(secrets, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  }
  return secrets;
}

export function tokenForActor(secrets, actorId) {
  if (actorId === 'human') return secrets.humanToken;
  return secrets.agents?.[actorId] || null;
}
