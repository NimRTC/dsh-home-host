'use strict';

function assertCapability(tenant, kind, value) {
  const allowed = (tenant.capabilities || {})[kind];
  if (!Array.isArray(allowed) || !allowed.includes(value)) {
    throw new Error(`capability denied: ${kind} "${value}" not allowed for app "${tenant.app}"`);
  }
}

function assertCommand(tenant, command) {
  assertCapability(tenant, 'commands', command);
}

function assertDataSource(tenant, source) {
  assertCapability(tenant, 'dataSources', source);
}

function assertNetwork(tenant, category) {
  assertCapability(tenant, 'network', category);
}

module.exports = { assertCapability, assertCommand, assertDataSource, assertNetwork };
