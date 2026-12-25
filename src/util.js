'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

function validateId(value, kind) {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw new Error(`invalid ${kind} "${value}": must match ${ID_RE}`);
  }
  return value;
}

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!raw) return fallback;
  return JSON.parse(raw);
}

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, file);
}

function writeJsonAtomic(file, obj) {
  writeAtomic(file, `${JSON.stringify(obj, null, 2)}\n`);
}

function assertInside(parent, child) {
  const resolvedParent = path.resolve(parent);
  const resolvedChild = path.resolve(child);
  const rel = path.relative(resolvedParent, resolvedChild);
  if (rel === '' || rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) {
    throw new Error(`path traversal denied: "${child}" escapes "${parent}"`);
  }
  return resolvedChild;
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

module.exports = { ID_RE, validateId, readJson, writeAtomic, writeJsonAtomic, assertInside, sha256 };
