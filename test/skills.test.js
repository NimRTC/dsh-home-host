'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const stockApp = require('../src/apps/stock');

const SKILLS_DIR = path.join(__dirname, '..', '.dsh', 'skills');
const KEBAB_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const KNOWN = {
  stock: new Set(stockApp.manifest.capabilities.commands),
  app: new Set(['list', 'init', 'upgrade']),
  member: new Set(['add', 'list', 'remove', 'login', 'logout', 'whoami']),
};

function skillDirs() {
  return fs.readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!m) throw new Error('missing YAML frontmatter');
  const fields = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z][\w-]*):\s*(.+)$/);
    if (kv) fields[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return { fields, body: text.slice(m[0].length) };
}

function commandsIn(text) {
  const out = [];
  const re = /homehost\s+(stock|app|member)\s+([a-z-]+)/g;
  let hit;
  while ((hit = re.exec(text)) !== null) out.push([hit[1], hit[2]]);
  return out;
}

test('every skill has valid frontmatter and a kebab-case name matching its folder', () => {
  const dirs = skillDirs();
  assert.ok(dirs.length >= 3, 'expected the three stock skills to be installed');

  for (const dir of dirs) {
    const file = path.join(SKILLS_DIR, dir, 'SKILL.md');
    assert.ok(fs.existsSync(file), `${dir}/SKILL.md missing`);
    const text = fs.readFileSync(file, 'utf8');
    const { fields, body } = parseFrontmatter(text);

    assert.match(fields.name || '', KEBAB_RE, `${dir}: name must be kebab-case`);
    assert.equal(fields.name, dir, `${dir}: frontmatter name must match the folder`);
    assert.ok((fields.description || '').length > 20, `${dir}: description must be a real trigger description`);
    assert.ok(body.trim().length > 200, `${dir}: body must contain instructions`);
    assert.ok(body.includes('homehost'), `${dir}: body must call the CLI, not implement storage itself`);
  }
});

test('skills only reference commands the app actually declares', () => {
  for (const dir of skillDirs()) {
    const text = fs.readFileSync(path.join(SKILLS_DIR, dir, 'SKILL.md'), 'utf8');
    for (const [group, sub] of commandsIn(text)) {
      assert.ok(KNOWN[group], `${dir}: unknown command group "${group}"`);
      assert.ok(KNOWN[group].has(sub), `${dir}: "${group} ${sub}" is not implemented`);
    }
  }
});

test('the shell never writes the ledger itself', () => {
  for (const dir of skillDirs()) {
    const text = fs.readFileSync(path.join(SKILLS_DIR, dir, 'SKILL.md'), 'utf8');
    // no file-writing instructions in the dialogue layer
    assert.ok(!/Write|写入\s*`?data\//.test(text), `${dir}: shell must not write data files`);
    assert.ok(!/(自己|直接)写(入)?\s*(台账|ledger)/.test(text), `${dir}: shell must not write the ledger`);
  }
});

test('backfill skill forbids auto-confirm', () => {
  const text = fs.readFileSync(path.join(SKILLS_DIR, 'stock-verify', 'SKILL.md'), 'utf8');
  assert.ok(text.includes('--confirm'), 'must document the confirm step');
  assert.ok(/不(要|得).{0,6}(自己|自动).{0,6}--confirm|永远不要自己 `--confirm`/.test(text),
    'must forbid the model from confirming on its own');
});
