'use strict';

const manifest = {
  app: 'stock',
  schemaVersion: 1,
  capabilities: {
    dataSources: ['akshare'],
    network: ['public-quotes'],
    commands: ['record', 'verify', 'report'],
  },
  contextProviders: {
    record: ['draft'],
    verify: ['statement', 'invalidation', 'check'],
    report: ['stats'],
  },
};

async function runPlaceholder({ command }) {
  return { app: 'stock', command, status: 'skeleton-placeholder' };
}

module.exports = { manifest, commands: ['record', 'verify', 'report'], runPlaceholder };
