'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { validateId } = require('./util');

const SECRET_RE = /pin|secret|token|password|passwd|api[_-]?key|credential/i;

function isSecretField(name) { return SECRET_RE.test(name); }

/**
 * Build the minimal context packet for one task.
 * Only fields declared in tenant.contextProviders[task] are included;
 * secret-looking fields are dropped even if declared.
 */
function buildContextPacket(tenant, { home, member, app, task, fields = {}, model = 'unknown' } = {}) {
  validateId(member, 'member');
  if (app !== tenant.app) throw new Error(`context app "${app}" does not match tenant "${tenant.app}"`);
  const providers = tenant.contextProviders || {};
  if (!Object.prototype.hasOwnProperty.call(providers, task)) {
    throw new Error(`undeclared context task "${task}" for app "${app}"`);
  }
  const allowed = providers[task].filter((f) => !isSecretField(f));
  const picked = {};
  for (const field of allowed) {
    if (Object.prototype.hasOwnProperty.call(fields, field)) picked[field] = fields[field];
  }
  const packet = { task, member, app, model, fields: picked };
  if (home) {
    appendAudit(home, {
      at: new Date().toISOString(), member, app, task,
      fields: Object.keys(picked), model,
    });
  }
  return packet;
}

function appendAudit(home, entry) {
  const dir = path.join(home, 'audit');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'context-log.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
}

module.exports = { buildContextPacket, appendAudit, isSecretField };
