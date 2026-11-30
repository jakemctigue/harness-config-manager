'use strict';
// Global Skill Editor: switch skills in the shared store ~/.agents/skills on or off for every
// harness at once. Off = the skill folder moves to ~/.agents/skills-disabled, a folder no harness
// reads, and every link to it in a harness skills folder (e.g. ~/.claude/skills/<name>) is removed
// and remembered. On = the folder moves back and those links are recreated.
// Before the first switch-off of the day the app takes an automatic backup of all skills.
const fs = require('fs');
const path = require('path');
const U = require('./util');
const P = require('./platform');
const skills = require('./skills');

const DISABLED = () => path.join(U.HOME, '.agents', 'skills-disabled');

// Harnesses that load ~/.agents/skills as a whole (checked against each program and its docs on
// 2026-11-29). Shown so it is clear who loses a skill when it is switched off here.
const DIRECT_READERS = ['Antigravity', 'Codex / ChatGPT app', 'Amp', 'Kilo', 'Gemini CLI', 'T3 Code (through Codex)'];

function listDir(p) { try { return fs.readdirSync(p, { withFileTypes: true }); } catch { return []; } }
const same = (a, b) => (P.IS_WIN || P.IS_MAC ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));

// Links in harness skills folders that point at store/<name>.
function linksTo(name, scanned) {
  const target = path.join(U.STORE, name);
  const s = scanned.get(name);
  if (!s) return [];
  return s.installs.filter((i) => i.kind === 'link' && i.enabled && i.target && same(i.target, target))
    .map((i) => ({ harness: i.harness, path: i.path }));
}

function list() {
  const state = U.loadState();
  const { skills: scanned, harnesses } = skills.scanInternal(state);
  const label = (id) => (harnesses.get(id) || {}).label || id;
  const rec = state.globalDisabled || {};
  const out = [];
  for (const e of listDir(U.STORE)) {
    const p = path.join(U.STORE, e.name);
    if (!(e.isDirectory() || e.isSymbolicLink()) || !skills.hasSkillMd(p)) continue;
    const links = linksTo(e.name, scanned);
    out.push({ name: e.name, enabled: true, description: skills.readFrontmatter(p).description || '',
      linkedFrom: links.map((l) => label(l.harness)) });
  }
  for (const e of listDir(DISABLED())) {
    const p = path.join(DISABLED(), e.name);
    if (!e.isDirectory() || !skills.hasSkillMd(p)) continue;
    const r = rec[e.name] || {};
    out.push({ name: e.name, enabled: false, description: skills.readFrontmatter(p).description || '',
      linkedFrom: (r.links || []).map((l) => label(l.harness)), disabledAt: r.at || null });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return { store: U.rel(U.STORE), disabledDir: U.rel(DISABLED()), directReaders: DIRECT_READERS, skills: out,
    lastBackup: state.globalSkillBackup || null };
}

// A backup of skills and the app's records before the first switch-off of the day.
function ensureBackup(state, res) {
  const last = state.globalSkillBackup && Date.parse(state.globalSkillBackup.at);
  if (last && Date.now() - last < 24 * 3600 * 1000) return;
  const b = require('./backup').create({ cats: ['skills', 'state'], label: 'before-global-skill-editor' });
  const st = U.loadState(); // create() logged to state; reload before recording
  st.globalSkillBackup = { at: new Date().toISOString(), name: b.name };
  U.saveState(st);
  Object.assign(state, U.loadState());
  res.backup = b.name;
}

function setEnabled({ names, enabled }) {
  const res = { changed: 0, errors: [], backup: null };
  let state = U.loadState();
  if (!enabled && (names || []).length) {
    try { ensureBackup(state, res); } catch (e) { res.errors.push('backup failed, nothing was changed: ' + e.message); return res; }
  }
  state = U.loadState();
  const { skills: scanned } = skills.scanInternal(state);
  state.globalDisabled = state.globalDisabled || {};
  for (const name of names || []) {
    if (!name || /[\\/]/.test(name) || name.startsWith('.')) { res.errors.push(`${name}: bad name`); continue; }
    const on = path.join(U.STORE, name), off = path.join(DISABLED(), name);
    try {
      if (!enabled) {
        if (!U.lstat(on)) throw new Error('not in ' + U.rel(U.STORE));
        if (U.lstat(off)) throw new Error(U.rel(off) + ' already exists');
        const links = linksTo(name, scanned);
        for (const l of links) skills.removeLink(l.path);
        U.ensureDir(DISABLED());
        try { fs.renameSync(on, off); } catch (e) {
          for (const l of links) { try { fs.symlinkSync(on, l.path, P.IS_WIN ? 'junction' : 'dir'); } catch {} } // put links back
          throw e;
        }
        state.globalDisabled[name] = { at: new Date().toISOString(), links };
      } else {
        if (!U.lstat(off)) throw new Error('not in ' + U.rel(DISABLED()));
        if (U.lstat(on)) throw new Error(U.rel(on) + ' already exists');
        fs.renameSync(off, on);
        const r = state.globalDisabled[name] || { links: [] };
        for (const l of r.links) {
          if (U.lstat(l.path)) { res.errors.push(`${name}: ${U.rel(l.path)} already exists, link not recreated`); continue; }
          try { U.ensureDir(path.dirname(l.path)); fs.symlinkSync(on, l.path, P.IS_WIN ? 'junction' : 'dir'); }
          catch (e) { res.errors.push(`${name}: could not recreate ${U.rel(l.path)}: ${e.message}`); }
        }
        delete state.globalDisabled[name];
      }
      res.changed++;
    } catch (e) { res.errors.push(`${name}: ${e.message}`); }
  }
  U.logOp(state, { op: enabled ? 'global-skill-enable' : 'global-skill-disable', names, changed: res.changed });
  U.saveState(state);
  return res;
}

module.exports = { list, setEnabled, DIRECT_READERS, DISABLED };
