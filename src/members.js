'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { validateId, readJson, writeJsonAtomic, sha256 } = require('./util');

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function membersFile(home) { return path.join(home, 'members.json'); }
function sessionsFile(home) { return path.join(home, 'sessions.json'); }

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

function listMembers(home) {
  return loadMembers(home).members.map((m) => ({ name: m.name, status: m.status, createdAt: m.createdAt }));
}

function removeMember(home, name) {
  validateId(name, 'member');
  const data = loadMembers(home);
  const before = data.members.length;
  data.members = data.members.filter((m) => m.name !== name);
  if (data.members.length === before) throw new Error(`member "${name}" not found`);
  saveMembers(home, data);
  const sessions = loadSessions(home);
  sessions.sessions = sessions.sessions.filter((s) => s.member !== name);
  saveSessions(home, sessions);
  return { name, removed: true };
}

function login(home, name, pin, ttlMs = SESSION_TTL_MS) {
  const member = getMember(home, name);
  if (!member) throw new Error(`member "${name}" not found`);
  if (member.status !== 'active') throw new Error(`member "${name}" is ${member.status}`);
  if (!verifyPin(pin, member)) throw new Error('invalid pin');
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const sessions = loadSessions(home);
  sessions.sessions.push({ tokenHash: sha256(token), member: name, expiresAt });
  saveSessions(home, sessions);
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

function logout(home, token) {
  if (!token) throw new Error('token required');
  const sessions = loadSessions(home);
  const hash = sha256(token);
  const before = sessions.sessions.length;
  sessions.sessions = sessions.sessions.filter((s) => s.tokenHash !== hash);
  saveSessions(home, sessions);
  return { loggedOut: sessions.sessions.length < before };
}

/** Resolve current member from session token first, then explicit --member. */
function resolveMember(home, { token, member } = {}) {
  const byToken = resolveByToken(home, token);
  if (byToken) {
    if (member && member !== byToken) throw new Error(`member mismatch: token is ${byToken}, requested ${member}`);
    return byToken;
  }
  if (token) throw new Error('invalid or expired session token');
  if (member) {
    validateId(member, 'member');
    if (!getMember(home, member)) throw new Error(`member "${member}" not found`);
    return member;
  }
  throw new Error('no current member: login or pass --member');
}

module.exports = {
  SESSION_TTL_MS, loadMembers, getMember, addMember, listMembers, removeMember,
  login, logout, resolveByToken, resolveMember, hashPin, verifyPin,
};
