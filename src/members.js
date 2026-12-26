'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { validateId, readJson, writeJsonAtomic, sha256 } = require('./util');

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_PIN_FAILURES = 5;
const PIN_LOCK_MS = 5 * 60 * 1000;
const REMOVED_DIR = '.removed';

function membersFile(home) { return path.join(home, 'members.json'); }
function sessionsFile(home) { return path.join(home, 'sessions.json'); }
/** 本机当前登录态：与数据根同目录，只存原始令牌，登出即删。 */
function sessionFile(home) { return path.join(home, '.session.json'); }

function loadMembers(home) {
  const data = readJson(membersFile(home), { members: [] });
  if (!Array.isArray(data.members)) throw new Error('corrupt members.json: members must be an array');
  return data;
}

function saveMembers(home, data) { writeJsonAtomic(membersFile(home), data); }

function loadSessions(home) {
  const data = readJson(sessionsFile(home), { sessions: [] });
  if (!Array.isArray(data.sessions)) throw new Error('corrupt sessions.json: sessions must be an array');
  return data;
}

function saveSessions(home, data) { writeJsonAtomic(sessionsFile(home), data); }

function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pin), salt, 64).toString('hex');
  return { pinSalt: salt, pinHash: hash };
}

function verifyPin(pin, member) {
  const candidate = crypto.scryptSync(String(pin), member.pinSalt, 64);
  const stored = Buffer.from(member.pinHash, 'hex');
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
}

/**
 * 校验成员口令。失败累计到 5 次锁 5 分钟——PIN 只有 4 位起步，
 * 不限速等于把「跨成员访问」交给暴力枚举。
 * @returns {object} 成员档案（已清除失败计数）。
 */
function authenticate(home, name, pin) {
  const data = loadMembers(home);
  const member = data.members.find((m) => m.name === name);
  if (!member) throw new Error(`member "${name}" not found`);
  if (member.status !== 'active') throw new Error(`member "${name}" is ${member.status}`);

  const now = Date.now();
  const lockedUntil = member.lockedUntil ? new Date(member.lockedUntil).getTime() : 0;
  if (lockedUntil > now) {
    const secs = Math.ceil((lockedUntil - now) / 1000);
    throw new Error(`too many failed pin attempts: member "${name}" locked for ${secs}s`);
  }

  if (!pin || !verifyPin(pin, member)) {
    member.failedPinAttempts = (member.failedPinAttempts || 0) + 1;
    if (member.failedPinAttempts >= MAX_PIN_FAILURES) {
      member.failedPinAttempts = 0;
      member.lockedUntil = new Date(now + PIN_LOCK_MS).toISOString();
      saveMembers(home, data);
      throw new Error(
        `invalid pin: too many failures, member "${name}" locked for ${Math.round(PIN_LOCK_MS / 1000)}s`,
      );
    }
    const left = MAX_PIN_FAILURES - member.failedPinAttempts;
    saveMembers(home, data);
    throw new Error(`invalid pin (${left} attempt(s) before lockout)`);
  }

  if (member.failedPinAttempts || member.lockedUntil) {
    delete member.failedPinAttempts;
    delete member.lockedUntil;
    saveMembers(home, data);
  }
  return member;
}

function getMember(home, name) {
  validateId(name, 'member');
  return loadMembers(home).members.find((m) => m.name === name) || null;
}

function addMember(home, name, pin) {
  validateId(name, 'member');
  if (!pin || String(pin).length < 4) throw new Error('pin must be at least 4 characters');
  const data = loadMembers(home);
  if (data.members.some((m) => m.name === name)) throw new Error(`member "${name}" already exists`);
  const member = { name, ...hashPin(pin), createdAt: new Date().toISOString(), status: 'active' };
  data.members.push(member);
  saveMembers(home, data);
  fs.mkdirSync(path.join(home, name), { recursive: true });
  return { name: member.name, status: member.status, createdAt: member.createdAt };
}

/**
 * 改 PIN：旧 PIN 本身就是凭据，所以不需要先登录（忘了会话也能改）。
 *
 * 改完必须吊销该成员**全部**会话：令牌代表的只是「当时过了 PIN」这件事，
 * 换 PIN 通常意味着怀疑泄露，旧令牌继续有效等于改密没生效。
 * @param {{name: string, oldPin: string, newPin: string}} input
 */
function changePin(home, { name, oldPin, newPin } = {}) {
  if (!newPin || String(newPin).length < 4) throw new Error('new pin must be at least 4 characters');
  if (String(oldPin) === String(newPin)) throw new Error('new pin must differ from the old one');
  // 走 authenticate 而不是自己比对：失败计数与 5 次锁定必须共用一份实现
  const authed = authenticate(home, name, oldPin);

  const data = loadMembers(home);
  const rec = data.members.find((m) => m.name === authed.name);
  Object.assign(rec, hashPin(newPin));
  delete rec.failedPinAttempts;
  delete rec.lockedUntil;
  saveMembers(home, data);

  const sessions = loadSessions(home);
  const before = sessions.sessions.length;
  sessions.sessions = sessions.sessions.filter((s) => s.member !== name);
  saveSessions(home, sessions);
  const local = loadSessionFile(home);
  if (local && local.member === name) clearSessionFile(home);

  return {
    name,
    changed: true,
    sessionsRevoked: before - sessions.sessions.length,
    hint: '旧会话已全部失效：用 member login <name> --pin <新 PIN> 重新登录',
  };
}

function listMembers(home) {  return loadMembers(home).members.map((m) => ({
    name: m.name,
    status: m.status,
    createdAt: m.createdAt,
    locked: Boolean(m.lockedUntil && new Date(m.lockedUntil).getTime() > Date.now()),
  }));
}

/**
 * 移除成员 = 撤权 + 处置数据，两步都不能省。
 *
 * 只把名字从注册表删掉、数据目录留在原地，等于「成员已移除但数据仍可被同机进程读到」。
 * 所以默认把数据目录整体移到 `<home>/.removed/<name>-<时间戳>/` 归档；
 * 要彻底删除必须显式 `--purge`，不做不可回头的事。
 */
function removeMember(home, name, options = {}) {
  validateId(name, 'member');
  const data = loadMembers(home);
  const before = data.members.length;
  data.members = data.members.filter((m) => m.name !== name);
  if (data.members.length === before) throw new Error(`member "${name}" not found`);
  saveMembers(home, data);

  const sessions = loadSessions(home);
  sessions.sessions = sessions.sessions.filter((s) => s.member !== name);
  saveSessions(home, sessions);

  const local = loadSessionFile(home);
  if (local && local.member === name) clearSessionFile(home);

  const dir = path.join(home, name);
  let disposition = 'none';
  let archivePath = null;
  if (fs.existsSync(dir)) {
    if (options.purge === true) {
      fs.rmSync(dir, { recursive: true, force: true });
      disposition = 'purged';
    } else {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const target = path.join(home, REMOVED_DIR, `${name}-${stamp}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      try {
        fs.renameSync(dir, target);
      } catch {
        fs.cpSync(dir, target, { recursive: true });
        fs.rmSync(dir, { recursive: true, force: true });
      }
      disposition = 'archived';
      archivePath = target;
    }
  }

  return {
    name,
    removed: true,
    data: disposition,
    archivePath,
    ...(disposition === 'archived'
      ? { hint: '数据已归档到 .removed/；确认不再需要时用 --purge 或手动删除该目录' }
      : {}),
  };
}

function login(home, name, pin, ttlMs = SESSION_TTL_MS) {
  authenticate(home, name, pin);
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const sessions = loadSessions(home);
  sessions.sessions.push({ tokenHash: sha256(token), member: name, expiresAt });
  saveSessions(home, sessions);
  saveSessionFile(home, { token, member: name, expiresAt });
  return { token, member: name, expiresAt };
}

function resolveByToken(home, token) {
  if (!token) return null;
  const sessions = loadSessions(home);
  const now = Date.now();
  const valid = sessions.sessions.filter((s) => new Date(s.expiresAt).getTime() > now);
  const hit = valid.find((s) => s.tokenHash === sha256(token));
  if (valid.length !== sessions.sessions.length) saveSessions(home, { sessions: valid });
  return hit ? hit.member : null;
}

function saveSessionFile(home, session) {
  writeJsonAtomic(sessionFile(home), { ...session, createdAt: new Date().toISOString() });
  try {
    fs.chmodSync(sessionFile(home), 0o600);
  } catch {
    // Windows 上 chmod 不生效；同一 OS 账户本来就能读磁盘，属于 docs/04 已声明的边界
  }
}

function loadSessionFile(home) {
  const data = readJson(sessionFile(home), null);
  if (!data || typeof data.token !== 'string' || typeof data.member !== 'string') return null;
  if (!data.expiresAt || new Date(data.expiresAt).getTime() <= Date.now()) return null;
  return data;
}

function clearSessionFile(home) {
  fs.rmSync(sessionFile(home), { force: true });
}

/** 登出：给了令牌就用它，没给就用本机当前登录态。 */
function logout(home, token) {
  const local = loadSessionFile(home);
  const effective = token || (local && local.token);
  if (!effective) throw new Error('token required (no current login either)');
  const sessions = loadSessions(home);
  const hash = sha256(effective);
  const before = sessions.sessions.length;
  sessions.sessions = sessions.sessions.filter((s) => s.tokenHash !== hash);
  saveSessions(home, sessions);
  if (local && local.token === effective) clearSessionFile(home);
  return { loggedOut: sessions.sessions.length < before };
}

/**
 * 解析当前成员。凭据只有两种：会话令牌（含本机登录态文件）或「成员 + PIN」现场认证。
 *
 * `--member <name>` 单独出现**不是**凭据：薄壳与模型能拼出任意成员名，
 * 一旦放行，成员隔离就形同虚设。它只用于核对当前会话，或配合 `--pin` 现场认证。
 */
function resolveMember(home, { token, member, pin } = {}) {
  if (token) {
    const byToken = resolveByToken(home, token);
    if (!byToken) throw new Error('invalid or expired session token');
    if (member && member !== byToken) {
      throw new Error(`member mismatch: session is ${byToken}, requested ${member}`);
    }
    return byToken;
  }

  const local = loadSessionFile(home);
  let current = null;
  if (local) {
    current = resolveByToken(home, local.token);
    if (!current) clearSessionFile(home);
  }
  if (current) {
    if (member && member !== current) {
      throw new Error(
        `member mismatch: current login is ${current}, requested ${member} ` +
          `(run: homehost member login ${member} --pin <pin>)`,
      );
    }
    return current;
  }

  if (member) {
    validateId(member, 'member');
    if (!pin) {
      throw new Error(
        `--member alone is not a credential: 在 ${home} 下没有登录会话（这是数据根，不是代码目录）。` +
          `先在该数据根执行 \`homehost member login ${member} --pin <pin>\`，或重复命令时带上 --pin`,
      );
    }
    authenticate(home, member, pin);
    return member;
  }

  throw new Error(`no current member: 在 ${home} 下没有登录会话，run \`homehost member login <name> --pin <pin>\``);
}

module.exports = {
  SESSION_TTL_MS, MAX_PIN_FAILURES, PIN_LOCK_MS, REMOVED_DIR,
  loadMembers, getMember, addMember, listMembers, removeMember, authenticate,
  changePin,
  login, logout, resolveByToken, resolveMember, hashPin, verifyPin,
  loadSessionFile, sessionFile,
};
