'use strict';
// Sandbox test for backup and restore, and for skills that come with plugins.
// Never touches the real home. Run: node test-backup.js (test.js runs it too).
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'skm-test3-'));
process.env.SKM_HOME = HOME;
const P = require('./lib/platform');
const backup = require('./lib/backup');
const skills = require('./lib/skills');

const w = (p, t) => { fs.mkdirSync(path.dirname(path.join(HOME, p)), { recursive: true }); fs.writeFileSync(path.join(HOME, p), t); };
const r = (p) => fs.readFileSync(path.join(HOME, p), 'utf8');
const has = (p) => fs.existsSync(path.join(HOME, p));
const isLink = (p) => { try { return fs.lstatSync(path.join(HOME, p)).isSymbolicLink(); } catch { return false; } };

// a small machine: store skill linked into a harness, a real harness skill, MCP config, plugin
// switches, instructions, an .env file with a secret
w('.agents/skills/alpha/SKILL.md', '---\nname: alpha\ndescription: Alpha\n---\n');
w('.agents/skills/alpha/scripts/run.sh', 'echo alpha');
w('.agents/skills/alpha/node_modules/big/index.js', 'skipped');
w('.agents/.skill-lock.json', JSON.stringify({ version: 3, skills: { alpha: { source: 'me/alpha' } } }));
fs.mkdirSync(path.join(HOME, '.claude/skills'), { recursive: true });
fs.symlinkSync(path.join(HOME, '.agents/skills/alpha'), path.join(HOME, '.claude/skills/alpha'), 'junction');
w('.claude/skills/mine/SKILL.md', '---\nname: mine\ndescription: Mine\n---\n');
w('.claude.json', JSON.stringify({ mcpServers: { a: { command: 'npx', args: ['a'] } } }, null, 2));
w('.claude/settings.json', JSON.stringify({ enabledPlugins: { 'p@m': true } }, null, 2));
w('.claude/CLAUDE.md', '# rules\n');
w('.codex/config.toml', 'model = "x"\n\n[plugins."cp@mk"]\nenabled = true\n');
w('.gemini/.env', 'GEMINI_API_KEY=supersecret\n');
const appCfg = path.relative(HOME, path.join(P.appData(), 'Claude', 'claude_desktop_config.json'));
w(appCfg, JSON.stringify({ mcpServers: { d: { command: 'node' } } }));

// ---------- path tokens ----------
assert.strictEqual(backup.toToken(path.join(HOME, '.claude.json')), '~/.claude.json');
assert.strictEqual(backup.toToken(path.join(P.appData(), 'Claude', 'x.json')), '$APPDATA/Claude/x.json');
assert.strictEqual(backup.fromToken('~/.claude.json'), path.join(HOME, '.claude.json'));
assert.throws(() => backup.fromToken('~/../evil'), /outside|unsafe/);
assert.throws(() => backup.fromToken('/etc/passwd'), /bad path/);

// ---------- what goes in ----------
const est = backup.estimate({ cats: backup.DEFAULT_CATS });
assert(est.byCat.skills.items >= 3 && est.byCat.mcp.items >= 2, JSON.stringify(est.byCat));
const items = backup.collect(backup.DEFAULT_CATS);
const byRel = (rel) => items.find((i) => i.rel === rel);
assert.strictEqual(byRel('~/.claude/skills/alpha').type, 'link');
assert.strictEqual(byRel('~/.claude/skills/alpha').target, '~/.agents/skills/alpha');
assert.strictEqual(byRel('~/.claude/skills/mine').type, 'dir');
assert(byRel('$APPDATA/Claude/claude_desktop_config.json'), 'app-data config included');
assert(!items.some((i) => i.rel === '~/.gemini/.env'), '.env files are opt-in');
assert(backup.collect(['env']).some((i) => i.rel === '~/.gemini/.env'), '.env included when asked');

// ---------- create (plain) and restore after damage ----------
const made = backup.create({ cats: backup.DEFAULT_CATS, label: 'before' });
assert(made.name.endsWith('-before.hcmbackup') && !made.encrypted && made.items > 0);
const listed = backup.list().backups;
assert.strictEqual(listed[0].name, made.name);
assert.strictEqual(listed[0].includesEnv, false);
// the zip never holds the skipped node_modules or the secret
const raw = fs.readFileSync(path.join(HOME, '.skill-manager', 'snapshots', made.name));
assert(!raw.includes(Buffer.from('supersecret')));
const un = backup.unpack(raw);
assert(!un.manifest.items.some((m) => (m.files || []).some((f) => f.p.includes('node_modules'))));

// break things
w('.claude.json', '{ "broken": true }');
fs.rmSync(path.join(HOME, '.agents/skills/alpha'), { recursive: true, force: true });
fs.unlinkSync(path.join(HOME, '.claude/skills/alpha')) ;
w('.claude/skills/mine/SKILL.md', 'edited');
fs.unlinkSync(path.join(HOME, appCfg));

let ins = backup.inspect({ name: made.name });
const st = (rel) => ins.items.find((i) => i.rel === rel).status;
assert.strictEqual(st('~/.claude.json'), 'changed');
assert.strictEqual(st('~/.agents/skills/alpha'), 'new');
assert.strictEqual(st('~/.claude/skills/alpha'), 'new');
assert.strictEqual(st('~/.claude/skills/mine'), 'changed');
assert.strictEqual(st('~/.claude/CLAUDE.md'), 'same');

let res = backup.restore({ name: made.name });
assert.deepStrictEqual(res.errors, []);
assert(res.changed >= 5 && res.skipped >= 1, JSON.stringify(res));
assert.deepStrictEqual(JSON.parse(r('.claude.json')).mcpServers.a, { command: 'npx', args: ['a'] });
assert.strictEqual(r('.agents/skills/alpha/scripts/run.sh'), 'echo alpha');
assert(isLink('.claude/skills/alpha') && has('.claude/skills/alpha/SKILL.md'), 'link recreated after its target');
assert(r('.claude/skills/mine/SKILL.md').includes('name: mine'));
assert(has(appCfg), 'app-data file restored');
// what the restore replaced was kept, not deleted
assert(res.replacedTo && fs.readdirSync(path.join(HOME, res.replacedTo.replace(/^~\//, ''))).length >= 2);
ins = backup.inspect({ name: made.name });
assert(ins.items.every((i) => i.status === 'same'), JSON.stringify(ins.items.filter((i) => i.status !== 'same')));
// restore of only one category touches nothing else
w('.claude.json', '{ "broken": 2 }');
w('.claude/CLAUDE.md', 'changed rules');
res = backup.restore({ name: made.name, cats: ['mcp'] });
assert(r('.claude.json').includes('mcpServers') && r('.claude/CLAUDE.md') === 'changed rules');

// ---------- encrypted, with env ----------
assert.throws(() => backup.create({ cats: ['env'], password: 'short' }), /8 characters/);
const enc = backup.create({ cats: ['env', 'mcp'], password: 'correct horse' });
assert(enc.encrypted);
const encRaw = fs.readFileSync(path.join(HOME, '.skill-manager', 'snapshots', enc.name));
assert(!encRaw.includes(Buffer.from('supersecret')) && !encRaw.includes(Buffer.from('mcpServers')), 'payload is encrypted');
assert.strictEqual(backup.list().backups.find((b) => b.name === enc.name).includesEnv, true);
assert.throws(() => backup.inspect({ name: enc.name }), /password/);
assert.throws(() => backup.inspect({ name: enc.name, password: 'wrong password' }), /wrong password/);
w('.gemini/.env', 'GEMINI_API_KEY=changed\n');
res = backup.restore({ name: enc.name, password: 'correct horse', cats: ['env'] });
assert.deepStrictEqual(res.errors, []);
assert.strictEqual(r('.gemini/.env'), 'GEMINI_API_KEY=supersecret\n');
// a backup from bytes (an uploaded file) works the same
assert(backup.inspect({ b64: encRaw.toString('base64'), password: 'correct horse' }).items.length > 0);
assert.throws(() => backup.inspect({ name: '../x.hcmbackup' }), /bad backup name/);
assert.throws(() => backup.unpack(Buffer.from('nope')), /not a Harness/);

// copy out
const outDir = path.join(HOME, 'usb'); fs.mkdirSync(outDir);
backup.copyTo({ name: made.name, folder: outDir });
assert(fs.existsSync(path.join(outDir, made.name)));
assert.throws(() => backup.copyTo({ name: made.name, folder: outDir }), /already exists/);

// ---------- Windows user environment variables (fake registry; the real one is never touched) ----------
{
  const reg = { OPENROUTER_API_KEY: { value: 'sk-or-real', expand: false }, Path: { value: '%USERPROFILE%\\bin', expand: true } };
  const writes = [];
  let broadcasts = 0;
  const saved = Object.assign({}, backup.userEnv);
  backup.userEnv.read = () => JSON.parse(JSON.stringify(reg));
  backup.userEnv.write = (name, v) => { writes.push([name, v]); reg[name] = v; };
  backup.userEnv.broadcast = () => { broadcasts++; };
  assert(!backup.collect(backup.DEFAULT_CATS).some((i) => i.type === 'regvar'), 'user env vars are opt-in');
  const eb = backup.create({ cats: ['userenv'], password: 'correct horse' });
  assert.strictEqual(backup.list().backups.find((b) => b.name === eb.name).includesEnv, true);
  const ebRaw = fs.readFileSync(path.join(HOME, '.skill-manager', 'snapshots', eb.name));
  assert(!ebRaw.includes(Buffer.from('sk-or-real')), 'env var values are encrypted');
  reg.OPENROUTER_API_KEY = { value: 'sk-or-changed', expand: false };
  delete reg.Path;
  reg.NEW_ONE = { value: 'keep me', expand: false };
  const ei = backup.inspect({ name: eb.name, password: 'correct horse' });
  const es = (n) => (ei.items.find((i) => i.rel === '$USERENV/' + n) || {}).status;
  if (P.IS_WIN) {
    assert.strictEqual(es('OPENROUTER_API_KEY'), 'changed');
    assert.strictEqual(es('Path'), 'new');
    const er = backup.restore({ name: eb.name, password: 'correct horse' });
    assert.deepStrictEqual(er.errors, []);
    assert.strictEqual(er.changed, 2);
    assert(er.envChanged && broadcasts === 1);
    assert.deepStrictEqual(reg.OPENROUTER_API_KEY, { value: 'sk-or-real', expand: false });
    assert.deepStrictEqual(reg.Path, { value: '%USERPROFILE%\\bin', expand: true }, 'REG_EXPAND_SZ kept');
    assert.strictEqual(reg.NEW_ONE.value, 'keep me', 'variables not in the backup are left alone');
    const prev = JSON.parse(fs.readFileSync(path.join(HOME, er.replacedTo.replace(/^~\//, ''), 'user-environment-before-restore.json'), 'utf8'));
    assert.deepStrictEqual(prev, { OPENROUTER_API_KEY: { value: 'sk-or-changed', expand: false }, Path: null }, 'old values kept for undo');
    assert(backup.inspect({ name: eb.name, password: 'correct horse' }).items.every((i) => i.status === 'same'));
  } else {
    assert.strictEqual(es('OPENROUTER_API_KEY'), 'invalid');
  }
  Object.assign(backup.userEnv, saved);
}

// ---------- skills that come with plugins ----------
w('.codex/skills/.system/imagegen/SKILL.md', '---\nname: imagegen\ndescription: Built in\n---\n');
w('.codex/plugins/cache/mk/cp/1.0.0/.codex-plugin/plugin.json', JSON.stringify({ name: 'cp', version: '1.0.0' }));
w('.codex/plugins/cache/mk/cp/1.0.0/skills/plug-skill/SKILL.md', '---\nname: plug-skill\ndescription: From a plugin\n---\n');
let sc = skills.scan();
const ps = sc.skills.find((s) => s.name === 'plug-skill');
assert(ps && ps.installs[0].kind === 'plugin' && ps.installs[0].plugin === 'cp' && ps.installs[0].readOnly && ps.installs[0].harness === 'codex');
assert.strictEqual(sc.skills.find((s) => s.name === 'imagegen').installs[0].plugin, 'built-in');
// toggling leaves plugin skills alone and says why
const t = skills.setEnabled({ names: ['plug-skill'], harnesses: null, enabled: false });
assert.strictEqual(t.changed, 0);
assert(/plugin cp/.test(t.errors.join()));
assert(has('.codex/plugins/cache/mk/cp/1.0.0/skills/plug-skill/SKILL.md'));
// a disabled plugin's skills are not listed
w('.codex/config.toml', 'model = "x"\n\n[plugins."cp@mk"]\nenabled = false\n');
sc = skills.scan();
assert(!sc.skills.some((s) => s.name === 'plug-skill' && s.installs.some((i) => i.kind === 'plugin')));

// ---------- Claude Desktop skills: account skills, its plugins, extensions ----------
{
  const cd = path.relative(HOME, path.join(P.appData(), 'Claude'));
  w(`${cd}/local-agent-mode-sessions/skills-plugin/acct/org/skills/docx/SKILL.md`, '---\nname: docx\ndescription: Word files\n---\n');
  w(`${cd}/rpm/org/acct/manifest.json`, JSON.stringify({ plugins: [{ id: 'plugin_1', name: 'eng', displayName: 'Engineering' }] }));
  w(`${cd}/rpm/org/acct/plugin_1/.claude-plugin/plugin.json`, JSON.stringify({ name: 'engineering', version: '1.2.0' }));
  w(`${cd}/rpm/org/acct/plugin_1/skills/code-review/SKILL.md`, '---\nname: code-review\ndescription: Review\n---\n');
  w(`${cd}/Claude Extensions/ext.win/manifest.json`, JSON.stringify({ name: 'win', display_name: 'Windows-MCP', server: { type: 'node' } }));
  w(`${cd}/Claude Extensions/ext.win/skills/windows-mcp/SKILL.md`, '---\nname: windows-mcp\ndescription: Desktop\n---\n');
  const s2 = skills.scan();
  const cdH = s2.harnesses.find((h) => h.id === 'claude-desktop');
  assert(cdH && cdH.label === 'Claude Desktop' && cdH.enabled === 3, JSON.stringify(cdH));
  const inst = (n) => s2.skills.find((s) => s.name === n).installs.find((i) => i.harness === 'claude-desktop');
  assert.strictEqual(inst('docx').plugin, 'your Claude account');
  assert.strictEqual(inst('code-review').plugin, 'engineering');
  assert.strictEqual(inst('windows-mcp').plugin, 'Windows-MCP');
  assert(inst('docx').readOnly);
  const pl = require('./lib/plugins');
  const cdp = pl.scan().items.find((i) => i.id === 'cd:plugin_1');
  assert(cdp && cdp.name === 'engineering' && cdp.readOnly && cdp.harness === 'Claude Desktop' && cdp.version === '1.2.0');
  assert(/managed in Claude Desktop/.test(pl.setEnabled({ ids: ['cd:plugin_1'], enabled: false }).errors.join()));
  // a store skill packaged for upload: the skill folder is the ZIP's root
  const ex = skills.exportZip({ name: 'alpha' });
  const z = require('./lib/mcpb').readZip(fs.readFileSync(path.join(HOME, ex.file.replace(/^~\//, ''))));
  const names = z.entries.map((e) => e.name).sort();
  assert(names.includes('alpha/SKILL.md') && names.includes('alpha/scripts/run.sh'), names.join());
  assert(!names.some((n) => n.includes('node_modules')));
  assert.throws(() => skills.exportZip({ name: 'nope' }), /not found/);
}

// ---------- Antigravity: global folder, built-in skills, enabled plugins ----------
{
  w('.gemini/config/skills/my-global/SKILL.md', '---\nname: my-global\ndescription: Global\n---\n');
  w('.gemini/antigravity/builtin/skills/browser/SKILL.md', '---\nname: browser\ndescription: Built in\n---\n');
  w('.gemini/antigravity-cli/builtin/skills/cli-only/SKILL.md', '---\nname: cli-only\ndescription: CLI built in\n---\n');
  w('.gemini/config/config.json', JSON.stringify({ plugins: { kit: { enabled: true, installedFrom: { marketplace: 'official', version: '1.3.0' } }, off: { enabled: false } }, userSettings: { x: 1 } }, null, 2));
  w('.gemini/config/plugins/kit/plugin.json', JSON.stringify({ name: 'kit', displayName: 'Data Kit', version: '1.3.0' }));
  w('.gemini/config/plugins/kit/skills/bq/SKILL.md', '---\nname: bq\ndescription: BigQuery\n---\n');
  w('.gemini/config/plugins/off/plugin.json', JSON.stringify({ name: 'off' }));
  w('.gemini/config/plugins/off/1.0.0/skills/hidden/SKILL.md', '---\nname: hidden\ndescription: Off\n---\n');
  let s3 = skills.scan();
  const ag = s3.harnesses.find((h) => h.id === 'gemini/config');
  assert(ag && ag.label === 'Antigravity' && ag.path === '~/.gemini/config/skills', JSON.stringify(ag));
  const agi = (n) => (s3.skills.find((s) => s.name === n) || { installs: [] }).installs.find((i) => i.harness === 'gemini/config');
  assert(agi('my-global') && agi('my-global').kind === 'dir');
  assert.strictEqual(agi('browser').plugin, 'built-in');
  assert.strictEqual(agi('bq').plugin, 'Data Kit');
  assert(!agi('hidden'), 'a disabled plugin\'s skills are not loaded');
  assert.strictEqual(s3.harnesses.find((h) => h.id === 'antigravity-cli').label, 'Antigravity CLI');
  // the plugin switch lives in config.json; switching it on loads its skills (from a version folder)
  const pl = require('./lib/plugins');
  const agp = pl.scan().items.filter((i) => i.harness === 'Antigravity');
  assert(agp.find((p) => p.id === 'ag:kit').enabled && !agp.find((p) => p.id === 'ag:off').enabled);
  assert.strictEqual(pl.setEnabled({ ids: ['ag:off'], enabled: true }).changed, 1);
  const cfg = JSON.parse(r('.gemini/config/config.json'));
  assert(cfg.plugins.off.enabled === true && cfg.userSettings.x === 1 && cfg.plugins.kit.installedFrom.version === '1.3.0', 'rest of config.json kept');
  s3 = skills.scan();
  assert.strictEqual(agi('hidden').plugin, 'off');
  // workspace skills of the projects Antigravity has open (here: a project folder with .agents/skills and .claude/skills)
  w('proj/.agents/skills/ws-skill/SKILL.md', '---\nname: ws-skill\ndescription: Workspace\n---\n');
  w('proj/.claude/skills/cl-skill/SKILL.md', '---\nname: cl-skill\ndescription: Claude folder\n---\n');
  const projUri = require('url').pathToFileURL(path.join(HOME, 'proj')).href;
  w('.gemini/config/projects/p1.json', JSON.stringify({ id: 'p1', name: 'proj', projectResources: { resources: [{ gitFolder: { folderUri: projUri } }] } }));
  w('.gemini/config/projects/gone.json', JSON.stringify({ id: 'gone', name: 'gone', projectResources: { resources: [{ folderUri: 'file:///nowhere/at/all' }] } }));
  s3 = skills.scan();
  // each project is its own entry; the main Antigravity entry holds only what loads everywhere
  const pj = (n) => (s3.skills.find((s) => s.name === n) || { installs: [] }).installs.find((i) => i.harness === 'antigravity-project:proj');
  assert(pj('ws-skill') && pj('ws-skill').readOnly && pj('cl-skill'));
  assert(!agi('ws-skill'), 'project skills are not counted under Antigravity itself');
  assert.strictEqual(s3.harnesses.find((h) => h.id === 'antigravity-project:proj').label, 'Antigravity project: proj');
  // its MCP config is labelled Antigravity too
  assert(require('./lib/mcp').sourceFiles().some(([label, f]) => label === 'Antigravity' && f.endsWith(path.join('config', 'mcp_config.json'))));
}

// ---------- Global Skill Editor: switch a store skill off for every harness, then back on ----------
{
  const gs = require('./lib/globalskills');
  w('.agents/skills/beta/SKILL.md', '---\nname: beta\ndescription: Beta\n---\n');
  fs.mkdirSync(path.join(HOME, '.codex/skills'), { recursive: true });
  fs.symlinkSync(path.join(HOME, '.agents/skills/alpha'), path.join(HOME, '.codex/skills/alpha'), 'junction');
  let l = gs.list();
  const row = (n) => l.skills.find((s) => s.name === n);
  assert(row('alpha').enabled && row('alpha').linkedFrom.length === 2, JSON.stringify(row('alpha')));
  assert(l.directReaders.includes('Antigravity'));
  const before = backup.list().backups.length;
  let res = gs.setEnabled({ names: ['alpha', 'beta'], enabled: false });
  assert.deepStrictEqual(res.errors, []);
  assert.strictEqual(res.changed, 2);
  assert(res.backup && backup.list().backups.length === before + 1, 'automatic backup before the first switch-off');
  assert(!has('.agents/skills/alpha') && has('.agents/skills-disabled/alpha/SKILL.md'), 'moved out of the store');
  assert(!isLink('.claude/skills/alpha') && !isLink('.codex/skills/alpha'), 'links removed, none left dangling');
  assert(!skills.scan().skills.some((s) => s.name === 'alpha' && s.installs.some((i) => i.enabled)), 'no harness sees it');
  l = gs.list();
  assert(!row('alpha').enabled && row('alpha').linkedFrom.length === 2);
  // a second switch-off the same day does not make another backup
  res = gs.setEnabled({ names: ['mine-not-in-store'], enabled: false });
  assert(!res.backup && /not in/.test(res.errors.join()));
  // back on: folder returns and both links come back
  res = gs.setEnabled({ names: ['alpha', 'beta'], enabled: true });
  assert.deepStrictEqual(res.errors, []);
  assert(has('.agents/skills/alpha/SKILL.md') && isLink('.claude/skills/alpha') && isLink('.codex/skills/alpha') && has('.codex/skills/alpha/SKILL.md'));
  assert(!has('.agents/skills-disabled/alpha'));
  assert.throws(() => { throw new Error(gs.setEnabled({ names: ['../x'], enabled: false }).errors.join()); }, /bad name/);
}

fs.rmSync(HOME, { recursive: true, force: true });
console.log('all backup sandbox tests passed');
