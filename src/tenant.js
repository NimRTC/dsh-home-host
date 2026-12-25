'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { validateId, readJson, writeJsonAtomic, assertInside } = require('./util');

function resolveHome(options = {}) {
  if (options.home) return path.resolve(options.home);
  if (process.env.HOMEHOST_HOME) return path.resolve(process.env.HOMEHOST_HOME);
  return path.resolve(__dirname, '..', 'data');
}

function tenantDir(home, member, app) {
  validateId(member, 'member');
  validateId(app, 'app');
  return assertInside(path.resolve(home), path.join(home, member, app));
}

function resolveMemberPath(home, member, app, ...parts) {
  const base = tenantDir(home, member, app);
  for (const part of parts) {
    if (path.isAbsolute(String(part))) throw new Error(`absolute path denied: "${part}"`);
  }
  return assertInside(base, path.join(base, ...parts.map(String)));
}

function validateTenant(manifest, app) {
  if (!manifest || typeof manifest !== 'object') throw new Error('tenant manifest must be an object');
  if (manifest.app !== app) throw new Error(`tenant.json app "${manifest.app}" does not match directory "${app}"`);
  if (!manifest.schemaVersion) throw new Error('tenant.json missing schemaVersion');
  const caps = manifest.capabilities || {};
  for (const key of ['dataSources', 'network', 'commands']) {
    if (!Array.isArray(caps[key])) throw new Error(`tenant.json capabilities.${key} must be an array`);
  }
  if (!manifest.contextProviders || typeof manifest.contextProviders !== 'object') {
    throw new Error('tenant.json contextProviders must be an object');
  }
  for (const [task, fields] of Object.entries(manifest.contextProviders)) {
    if (!Array.isArray(fields)) throw new Error(`contextProviders.${task} must be an array of field names`);
  }
  return manifest;
}

function loadTenant(home, member, app) {
  const file = resolveMemberPath(home, member, app, 'tenant.json');
  if (!fs.existsSync(file)) throw new Error(`tenant not initialized: ${path.join(member, app)} (run: homehost app init ${app} --member ${member})`);
  return validateTenant(readJson(file, null), app);
}

function initTenant(home, member, app, manifest) {
  validateId(member, 'member');
  validateId(app, 'app');
  const validated = validateTenant(manifest, app);
  const dir = tenantDir(home, member, app);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'tenant.json');
  if (fs.existsSync(file)) throw new Error(`tenant already initialized: ${path.join(member, app)}`);
  writeJsonAtomic(file, validated);
  return validated;
}

/**
 * 计算「现有 tenant.json → 应用当前 manifest」的增量。
 *
 * 只加不减：给成员收窄能力属于撤权，必须手工改 tenant.json 并留痕，
 * 不能由一次 `app upgrade` 顺手完成。新增的每条能力/字段都会打印出来要求确认。
 */
function planTenantUpgrade(current, desired, app) {
  const target = validateTenant(desired, app);
  const added = { dataSources: [], network: [], commands: [], contextTasks: [] };
  for (const key of ['dataSources', 'network', 'commands']) {
    for (const v of target.capabilities[key]) {
      if (!current.capabilities[key].includes(v)) added[key].push(v);
    }
  }
  const contextProviders = { ...current.contextProviders };
  for (const [task, fields] of Object.entries(target.contextProviders)) {
    const have = contextProviders[task];
    if (!have) {
      contextProviders[task] = [...fields];
      added.contextTasks.push(task);
    } else {
      const miss = fields.filter((f) => !have.includes(f));
      if (miss.length > 0) {
        contextProviders[task] = [...have, ...miss];
        added.contextTasks.push(task);
      }
    }
  }
  const next = {
    ...current,
    capabilities: {
      ...current.capabilities,
      dataSources: [...new Set([...current.capabilities.dataSources, ...target.capabilities.dataSources])],
      network: [...new Set([...current.capabilities.network, ...target.capabilities.network])],
      commands: [...new Set([...current.capabilities.commands, ...target.capabilities.commands])],
    },
    contextProviders,
  };
  const changed = added.dataSources.length + added.network.length
    + added.commands.length + added.contextTasks.length > 0;
  return { changed, added, next };
}

function upgradeTenant(home, member, app, manifest, options = {}) {
  validateId(member, 'member');
  validateId(app, 'app');
  const file = resolveMemberPath(home, member, app, 'tenant.json');
  if (!fs.existsSync(file)) {
    throw new Error(`tenant not initialized: ${path.join(member, app)} (run: homehost app init ${app})`);
  }
  const current = validateTenant(readJson(file, null), app);
  const plan = planTenantUpgrade(current, manifest, app);
  if (!plan.changed) return { changed: false, applied: false, added: plan.added, manifest: current };
  if (options.confirm !== true) {
    return {
      changed: true,
      applied: false,
      added: plan.added,
      manifest: current,
      hint: '以上为待新增项；确认后加 --confirm 落盘（只加不减，撤权需手工改 tenant.json）',
    };
  }
  writeJsonAtomic(file, plan.next);
  return { changed: true, applied: true, added: plan.added, manifest: plan.next };
}

function listApps(home, member) {
  validateId(member, 'member');
  const memberDir = path.join(home, member);
  if (!fs.existsSync(memberDir)) return [];
  return fs.readdirSync(memberDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(memberDir, e.name, 'tenant.json')))
    .map((e) => e.name)
    .sort();
}

module.exports = {
  resolveHome, tenantDir, resolveMemberPath, validateTenant, loadTenant, initTenant,
  planTenantUpgrade, upgradeTenant, listApps,
};
