import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import * as core from '../adb/core.mjs';
import * as methods from '../adb/install-method.mjs';
import * as sessionwriter from '../adb/sessionwriter.mjs';
import * as permissions from '../adb/post-install-permissions.mjs';
import * as pending from '../adb/pending-install.mjs';

const AGENT = 'com.ebro.horizon.agent', BETA = 'com.ebro.horizon.beta';
const temporary = '/data/local/tmp/habro-desay-12345678-1234-4123-8123-123456789abc';
const metadataFor = (packageName = AGENT, overrides = {}) => ({ format: 'apk', packageName, versionCode: '42', splitNames: [], obbCount: 0, obbEntries: [], extractedBytes: 3, ...overrides });
const selection = (packageName = AGENT, overrides = {}) => ({ file: new File(['apk'], packageName + '.apk'), metadata: metadataFor(packageName, overrides) });

// Run the existing browser entry point with a minimal DOM boundary; handlers
// and state transitions are real. No test hooks are shipped in application code.
async function browser(storage = new Map(), options = {}) {
  const html = await readFile(new URL('../adb/index.html', import.meta.url), 'utf8');
  const nodes = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(m => [m[1], {
    textContent: '', innerHTML: '', hidden: false, disabled: false, value: '', dataset: {}, open: false,
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, scrollIntoView() {},
    classList: { add() {}, remove() {}, toggle() {} },
  }]));
  const select = nodes.get('installerMethod');
  select.value = /<select id="installerMethod"[^>]*>\s*<option value="([^"]+)"/.exec(html)[1];
  const listeners = new Map();
  const events = [], calls = [], deviceCalls = [], permissionRuns = [], uploads = new Map(), activities = [], toasts = [];
  const selections = new Map((options.selections || []).map(item => [item.file, item.metadata]));
  const installed = new Map((options.installed || []).map(item => [item.user + ':' + item.packageName, { ...item }]));
  const answers = [...(options.answers || [])];
  const adb = { serial: 'vehicle' };
  let context, installCount = 0, lockHeld = false, groupedMetadata = null, sessionUser = 0;
  const findInstalled = (user, packageName) => installed.get(user + ':' + packageName);
  const install = (metadata, user) => {
    installCount++;
    events.push(['install', metadata.packageName, user]);
    if (options.failInstallAt === installCount) return { stdout: 'Failure [INSTALL_FAILED_USER_RESTRICTED]', stderr: '', exitCode: 1 };
    installed.set(user + ':' + metadata.packageName, { ...metadata, user, versionCode: options.wrongVersionAt === installCount ? '41' : metadata.versionCode });
    return { stdout: 'Success', stderr: '', exitCode: 0, incomplete: options.incompleteInstallAt === installCount };
  };
  const runShell = async (session, wrapped, config = {}) => {
    deviceCalls.push(session);
    assert.equal(session, adb); config.signal?.throwIfAborted();
    const marker = /HABRO_EXIT_[a-f0-9]+/.exec(wrapped)?.[0];
    assert(marker, 'Every installation/permission command needs a completion marker');
    const script = wrapped.split('\nhabro_exit_status=$?')[0];
    calls.push(script);
    let response = { stdout: '', stderr: '', exitCode: 0 }, match;
    if ((match = /^pm list packages --show-versioncode --user (\d+) '([^']+)'$/.exec(script))) {
      const current = findInstalled(Number(match[1]), match[2]);
      response.stdout = current ? `package:${current.packageName} versionCode:${current.versionCode}` : '';
    } else if ((match = /^pm path --user (\d+) '([^']+)'$/.exec(script))) {
      const current = findInstalled(Number(match[1]), match[2]);
      if (current) response.stdout = ['base', ...(current.splitNames || [])].map(name => `package:/data/app/${current.packageName}/${name}.apk`).join('\n');
    } else if ((match = /^dumpsys package '([^']+)'$/.exec(script))) {
      const current = [...installed.values()].find(item => item.packageName === match[1]);
      if (current) response.stdout = `Package [${current.packageName}] (fixture):\n  splits=[${['base', ...(current.splitNames || [])].join(', ')}]`;
    } else if ((match = /^pm install -r --user (\d+) '([^']+)'$/.exec(script))) {
      const metadata = uploads.get(match[2]); assert(metadata, 'Install must use an uploaded APK');
      response = install(metadata, Number(match[1]));
    } else if ((match = /^pm install-create -r --user (\d+) -S \d+$/.exec(script))) {
      sessionUser = Number(match[1]); response.stdout = 'Success: created install session [7]';
    } else if (script.startsWith('pm install-write ')) response.stdout = 'Success';
    else if (script === 'pm install-commit 7') response = install(groupedMetadata, sessionUser);
    else if ((match = /^pm grant --user (\d+) '([^']+)' '([^']+)'$/.exec(script))) {
      events.push(['grant', match[2], Number(match[1]), match[3]]);
      if (options.disconnectDuringPermissions) context.ui.state.adb = null;
      if (match[3] === options.deniedPermission) response = { stdout: '', stderr: 'SecurityException: Permission is not a changeable permission type', exitCode: 1 };
    } else if ((match = /^dumpsys package check-permission '([^']+)' '([^']+)' (\d+)$/.exec(script))) response.stdout = match[1] === options.deniedPermission ? '-1' : '0';
    else if ((match = /^appops set --user (\d+) '([^']+)' '([^']+)' allow$/.exec(script))) events.push(['appop', match[2], Number(match[1]), match[3]]);
    else if ((match = /^appops get --user (\d+) '([^']+)' '([^']+)'$/.exec(script))) response.stdout = match[3] + ': allow';
    else assert(/^(?:mkdir -p|rm -rf|pm install-abandon) /.test(script), 'Unexpected device command: ' + script);
    return { stdout: response.stdout + (response.incomplete ? '' : `\n${marker}:${response.exitCode}\n`), stderr: response.stderr, exitCode: response.exitCode };
  };
  const verifyInstallation = async (transport, metadata, user) => {
    events.push(['verify-attempt', metadata.packageName, user]);
    const result = await sessionwriter.verifyInstallation(transport, metadata, user);
    events.push(['verified', metadata.packageName, user]);
    return result;
  };
  const auxiliaryInstall = method => async args => {
    events.push(['helper', method, args.metadata.packageName]);
    if (options.helperError) throw options.helperError;
    if (method === 'desay') await args.onInvoking({ temporary });
    const response = install(args.metadata, 0);
    if (response.exitCode) throw Object.assign(new Error(response.stdout), { uncertain: true, temporary });
    const result = await verifyInstallation(args.transport, args.metadata, 0);
    return { ...result, status: 'success', obbSkipped: [], diagnostic: 'Helper installation verified.' };
  };
  const boundary = {
    async confirm() { return answers.length ? answers.shift() : true; },
    async push(session, file, path, signal) { assert.equal(session, adb); signal?.throwIfAborted(); if (options.cancelDuringUpload) throw new DOMException('Cancelado', 'AbortError'); uploads.set(path, selections.get(file)); },
    activity(message, error) { activities.push({ message, error }); },
    toast(message) { toasts.push(message); },
    async refresh() { events.push(['refresh']); },
  };
  context = vm.createContext({ ...core, ...methods, ...sessionwriter, ...permissions, ...pending, Blob, File, DOMException, AbortController, console, crypto: webcrypto, boundary,
    runShell, verifyInstallation,
    inspectStandardApks: async (files, { split }) => {
      const identities = files.map(file => { const metadata = selections.get(file); assert(metadata, 'APK fixture must have an identity'); return metadata; });
      groupedMetadata = split ? options.groupedMetadata : null;
      if (split) assert(groupedMetadata, 'Split fixture must provide its complete identity');
      return split ? [groupedMetadata] : identities;
    },
    applyPostInstallPermissions: async args => {
      permissionRuns.push({ packageName: args.packageName, user: args.user, connected: args.transport.current() });
      events.push(['configure', args.packageName, args.user]);
      if (options.permissionError) throw options.permissionError;
      return permissions.applyPostInstallPermissions(args);
    },
    installWithDesay: auxiliaryInstall('desay'), installWithSessionWriter: auxiliaryInstall('sessionwriter'),
    verifyAndCleanDesay: async (transport, metadata) => {
      events.push(['recover', metadata.packageName]);
      if (options.pendingError) throw options.pendingError;
      return options.pendingFailed ? { status: 'failed', packageName: metadata.packageName, actualVersion: null } : { ...await verifyInstallation(transport, metadata, 0), status: 'success' };
    },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    document: { getElementById: id => { assert(nodes.has(id), 'Missing DOM node ' + id); return nodes.get(id); }, querySelectorAll: () => [], documentElement: { dataset: {} }, addEventListener() {} },
    window: { addEventListener: (name, fn) => { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); }, scrollTo() {} },
    location: { hash: '#installer' }, navigator: { locks: { async request(name, config, fn) {
      assert.equal(lockHeld, false, 'An installation must not reacquire its own lock');
      lockHeld = true; events.push(['lock', name]);
      if (options.replaceAdbOnLock) { await Promise.resolve(); context.ui.state.adb = options.replaceAdbOnLock; }
      try { return await fn({ name }); } finally { lockHeld = false; }
    } } }, history: {}, setTimeout, clearTimeout,
  });
  const source = (await readFile(new URL('../adb/app.js', import.meta.url), 'utf8')).replace(/^import .+;\n/gm, '');
  vm.runInContext(source + `
    confirmAction = boundary.confirm; pushFile = boundary.push;
    activity = boundary.activity; toast = boundary.toast; refreshApps = boundary.refresh;
    globalThis.ui = { installer, state, installFiles, startGuidedInstall, verifyPendingInstall, retryInstalledPermissions };
  `, context);
  return { nodes, ui: context.ui, adb, events, calls, deviceCalls, permissionRuns, installed, activities, toasts,
    pagehide: () => { for (const fn of listeners.get('pagehide') || []) fn(); } };
}

async function connectedBrowser(options = {}) {
  const b = await browser(options.storage || new Map(), options);
  b.ui.state.adb = b.adb; b.ui.state.user = options.user ?? 0;
  return b;
}
function prepareGuided(b, selected, method) {
  b.ui.installer.file = selected.file; b.ui.installer.metadata = selected.metadata;
  b.nodes.get('installerMethod').value = method;
}
function assertVerifiedBeforePermissions(b, packageName, user) {
  const important = b.events.filter(event => ['install', 'verified', 'configure'].includes(event[0]) && event[1] === packageName);
  assert.deepEqual(important, [['install', packageName, user], ['verified', packageName, user], ['configure', packageName, user]]);
}

test('method change clears prior result and diagnostic while retaining uncertain attempt', async () => {
  const b = await browser(); assert.equal(b.nodes.get('installerMethod').value, 'auto');
  b.nodes.get('installerLog').textContent = 'old private diagnostic'; b.nodes.get('installerResultTitle').textContent = 'old result';
  b.nodes.get('installerDiagnostics').open = true;
  const pending = { method: 'desay', metadata: { packageName: 'com.example.app', versionCode: '42' } }; b.ui.installer.pending = pending;
  b.nodes.get('installerMethod').value = 'standard'; b.nodes.get('installerMethod').onchange();
  assert.equal(b.nodes.get('installerLog').textContent, ''); assert.equal(b.nodes.get('installerResultTitle').textContent, '');
  assert.equal(b.nodes.get('installerResult').hidden, true); assert.equal(b.nodes.get('installerDiagnostics').open, false);
  assert.equal(b.ui.installer.pending, pending); assert.equal(b.nodes.get('installerStart').disabled, true);
});
test('Apps installation entry point refuses unresolved attempt', async () => {
  const b = await browser(); b.ui.state.adb = {}; b.ui.state.user = 0;
  b.ui.installer.pending = { method: 'desay' };
  await assert.rejects(b.ui.installFiles([new File(['apk'], 'test.apk')]), /pendiente|anterior/i);
});
test('pending attempt survives reload and pagehide without exposing APK bytes', async () => {
  const { savePendingInstall } = await import('../adb/pending-install.mjs');
  const storage = new Map(), b = await browser(storage);
  const attempt = { method: 'desay', user: 0, serial: 'vehicle', temporary: '/data/local/tmp/habro-desay-12345678-1234-4123-8123-123456789abc', metadata: { format: 'apk', packageName: 'com.example.app', versionCode: '42', splitNames: [] } };
  savePendingInstall(attempt, { setItem: (k, v) => storage.set(k, v) });
  const loaded = await browser(storage); assert.equal(loaded.ui.installer.pending.serial, 'vehicle');
  loaded.pagehide(); const restored = await browser(storage);
  assert.equal(restored.ui.installer.pending.metadata.packageName, 'com.example.app');
  assert.equal(restored.nodes.get('installerStart').disabled, true);
});

for (const method of ['standard', 'desay', 'sessionwriter']) for (const packageName of [AGENT, BETA]) {
  test(`new ${packageName} via guided ${method} verifies then configures exactly once`, async () => {
    const selected = selection(packageName), user = method === 'standard' ? 10 : 0;
    const b = await connectedBrowser({ selections: [selected], user }); prepareGuided(b, selected, method);
    await b.ui.startGuidedInstall();
    assert.deepEqual(b.permissionRuns, [{ packageName, user, connected: true }]);
    assertVerifiedBeforePermissions(b, packageName, user);
    assert.equal(b.events.filter(event => event[0] === 'lock').length, 1);
    assert.equal(b.nodes.get('installerResult').dataset.status, 'success');
    assert.equal(b.nodes.get('installerResultTitle').textContent, 'Aplicación instalada y verificada');
    assert.equal(b.ui.installer.pending, null); assert.equal(b.ui.state.operation, null); assert.equal(b.ui.installer.busy, false);
  });

  test(`updating ${packageName} via guided ${method} preserves existing permissions`, async () => {
    const selected = selection(packageName), user = method === 'standard' ? 10 : 0;
    const b = await connectedBrowser({ selections: [selected], user, installed: [{ ...selected.metadata, versionCode: '41', user }] }); prepareGuided(b, selected, method);
    await b.ui.startGuidedInstall();
    assert.deepEqual(b.permissionRuns, []);
    assert.deepEqual(b.events.filter(event => ['grant', 'appop'].includes(event[0])), []);
    assert.equal(b.installed.get(user + ':' + packageName).versionCode, '42');
    assert.equal(b.nodes.get('installerResult').dataset.status, 'success');
    assert(b.nodes.get('installerResultText').textContent.includes('Actualización: se conservan los permisos existentes.'));
  });
}

test('Apps entry installs and configures one new APK for the selected Android user', async () => {
  const selected = selection(AGENT), b = await connectedBrowser({ selections: [selected], user: 10 });
  assert.equal(await b.ui.installFiles([selected.file]), true);
  assertVerifiedBeforePermissions(b, AGENT, 10);
  assert.deepEqual(b.permissionRuns, [{ packageName: AGENT, user: 10, connected: true }]);
  assert.equal(b.nodes.get('installerResult').dataset.status, 'success');
  assert.equal(b.events.filter(event => event[0] === 'lock').length, 1);
});

test('Apps split session verifies the complete package before a single permission setup', async () => {
  const base = selection(BETA), part = { file: new File(['split'], 'config.es.apk'), metadata: metadataFor(BETA) };
  const group = metadataFor(BETA, { format: 'split-apk', splitNames: ['config.es'] });
  const b = await connectedBrowser({ selections: [base, part], groupedMetadata: group, user: 10, answers: [true, true] });
  assert.equal(await b.ui.installFiles([base.file, part.file]), true);
  assertVerifiedBeforePermissions(b, BETA, 10);
  assert.deepEqual(b.permissionRuns, [{ packageName: BETA, user: 10, connected: true }]);
  assert.deepEqual(b.installed.get('10:' + BETA).splitNames, ['config.es']);
  assert.equal(b.calls.filter(command => command === 'pm install-commit 7').length, 1);
  assert.equal(b.nodes.get('installerResult').dataset.status, 'success');
});

test('Apps batch configures the first successful app even when the second install fails', async () => {
  const first = selection(AGENT), second = selection(BETA);
  const b = await connectedBrowser({ selections: [first, second], answers: [false, true], failInstallAt: 2 });
  await assert.rejects(b.ui.installFiles([first.file, second.file]), error => error.uncertain === false && error.metadata.packageName === BETA);
  assertVerifiedBeforePermissions(b, AGENT, 0);
  assert.deepEqual(b.permissionRuns, [{ packageName: AGENT, user: 0, connected: true }]);
  assert.equal(b.installed.has('0:' + AGENT), true); assert.equal(b.installed.has('0:' + BETA), false);
  assert.equal(b.ui.installer.pending, null); assert.equal(b.ui.state.operation, null);
});

test('Apps batch retains an earlier permission warning when the next app completes', async () => {
  const first = selection(AGENT), second = selection(BETA);
  const b = await connectedBrowser({ selections: [first, second], answers: [false, true], deniedPermission: 'android.permission.INSTALL_PACKAGES' });
  assert.equal(await b.ui.installFiles([first.file, second.file]), true);
  assert.deepEqual(b.permissionRuns.map(run => run.packageName), [AGENT, BETA]);
  assert.equal(b.nodes.get('installerResult').dataset.status, 'warning');
  const summary = b.nodes.get('installerResultText').textContent, diagnostic = b.nodes.get('installerLog').textContent;
  assert(summary.includes(AGENT)); assert(summary.includes(BETA));
  assert(diagnostic.includes(AGENT)); assert(diagnostic.includes('INSTALL_PACKAGES')); assert(diagnostic.includes('SecurityException'));
  assert.equal(b.toasts.at(-1), 'Instalación completada; revisa los permisos pendientes en el instalador.');
});

test('Apps batch retains earlier permission diagnostics if a later APK installation fails', async () => {
  const first = selection(AGENT), second = selection(BETA), third = selection('com.example.third');
  const b = await connectedBrowser({ selections: [first, second, third], answers: [false, true], deniedPermission: 'android.permission.INSTALL_PACKAGES', failInstallAt: 3 });
  await assert.rejects(b.ui.installFiles([first.file, second.file, third.file]), error => error.uncertain === false && error.metadata.packageName === third.metadata.packageName);
  assert.deepEqual(b.permissionRuns.map(run => run.packageName), [AGENT, BETA]);
  assert.equal(b.installed.has('0:' + third.metadata.packageName), false);
  assert.equal(b.nodes.get('installerResult').dataset.status, 'warning');
  const summary = b.nodes.get('installerResultText').textContent, diagnostic = b.nodes.get('installerLog').textContent;
  assert(summary.includes(AGENT)); assert(summary.includes(BETA));
  assert(diagnostic.includes(AGENT)); assert(diagnostic.includes('INSTALL_PACKAGES')); assert(diagnostic.includes('SecurityException'));
});

test('An unrelated newly installed package receives no automatic permission changes', async () => {
  const selected = selection('com.example.unrelated'), b = await connectedBrowser({ selections: [selected] });
  await b.ui.installFiles([selected.file]);
  assert.deepEqual(b.permissionRuns, []);
  assert.deepEqual(b.events.filter(event => ['grant', 'appop'].includes(event[0])), []);
  assert.equal(b.installed.has('0:' + selected.metadata.packageName), true);
  assert.equal(b.nodes.get('installerResult').dataset.status, 'success');
});

test('A protected permission rejection keeps the installed app and reports a partial configuration', async () => {
  const selected = selection(AGENT);
  const b = await connectedBrowser({ selections: [selected], deniedPermission: 'android.permission.INSTALL_PACKAGES' }); prepareGuided(b, selected, 'standard');
  await b.ui.startGuidedInstall();
  assertVerifiedBeforePermissions(b, AGENT, 0);
  assert.equal(b.installed.has('0:' + AGENT), true); assert.equal(b.ui.installer.pending, null);
  assert.equal(b.events.filter(event => event[0] === 'grant').length, 9);
  assert.deepEqual(b.events.filter(event => event[0] === 'appop').map(event => event[3]), ['GET_USAGE_STATS', 'SYSTEM_ALERT_WINDOW']);
  assert.equal(b.nodes.get('installerResult').dataset.status, 'warning');
  assert.equal(b.nodes.get('installerResultTitle').textContent, 'Aplicación instalada; revisa los permisos');
  assert(b.nodes.get('installerResultText').textContent.includes('10/11'));
  assert(b.nodes.get('installerLog').textContent.includes('SecurityException'));
});

test('Disconnect during permissions does not turn a verified installation into an uncertain install', async () => {
  const selected = selection(BETA), b = await connectedBrowser({ selections: [selected], disconnectDuringPermissions: true }); prepareGuided(b, selected, 'desay');
  await b.ui.startGuidedInstall();
  assertVerifiedBeforePermissions(b, BETA, 0);
  assert.equal(b.ui.state.adb, null); assert.equal(b.installed.has('0:' + BETA), true);
  assert.equal(b.ui.installer.pending, null); assert.equal(b.ui.state.operation, null);
  assert.equal(b.permissionRuns.length, 1); assert.equal(b.events.filter(event => event[0] === 'grant').length, 1);
  assert.equal(b.nodes.get('installerResult').dataset.status, 'warning');
  assert.equal(b.nodes.get('installerResultTitle').textContent, 'Aplicación instalada; revisa los permisos');
});

test('An unexpected permission runner exception preserves verified installation status', async () => {
  const selected = selection(AGENT), b = await connectedBrowser({ selections: [selected], permissionError: new Error('Permission transport unavailable') }); prepareGuided(b, selected, 'sessionwriter');
  await b.ui.startGuidedInstall();
  assertVerifiedBeforePermissions(b, AGENT, 0);
  assert.equal(b.ui.installer.pending, null); assert.equal(b.installed.has('0:' + AGENT), true);
  assert.equal(b.nodes.get('installerResultTitle').textContent, 'Aplicación instalada; revisa los permisos');
  assert.equal(b.nodes.get('installerResult').dataset.status, 'warning');
});

for (const [label, failure, expectedPending, expectedStatus] of [
  ['rejected installation', { failInstallAt: 1 }, false, 'error'],
  ['incomplete installation response', { incompleteInstallAt: 1 }, true, 'warning'],
  ['installed version does not match', { wrongVersionAt: 1 }, true, 'warning'],
  ['cancellation during preparation', { cancelDuringUpload: true }, false, 'progress'],
]) test(`${label} never configures permissions`, async () => {
  const selected = selection(AGENT), b = await connectedBrowser({ selections: [selected], ...failure }); prepareGuided(b, selected, 'standard');
  await b.ui.startGuidedInstall();
  assert.deepEqual(b.permissionRuns, []);
  assert.deepEqual(b.events.filter(event => ['grant', 'appop'].includes(event[0])), []);
  assert.equal(Boolean(b.ui.installer.pending), expectedPending);
  assert.equal(b.nodes.get('installerResult').dataset.status, expectedStatus);
  if (expectedPending) assert.equal(b.ui.installer.pending.newInstall, true);
});

test('Cancelling confirmation starts neither installation nor permission setup', async () => {
  const selected = selection(BETA), b = await connectedBrowser({ selections: [selected], answers: [false] }); prepareGuided(b, selected, 'standard');
  await b.ui.startGuidedInstall();
  assert.deepEqual(b.permissionRuns, []); assert.deepEqual(b.calls, []);
  assert.deepEqual(b.events.filter(event => event[0] === 'install'), []);
  assert.equal(b.ui.installer.pending, null); assert.equal(b.ui.installer.busy, false);
});

for (const method of ['desay', 'sessionwriter']) test(`A ${method} helper failure never starts permission setup`, async () => {
  const selected = selection(AGENT), error = Object.assign(new Error('Unconfirmed helper outcome'), { uncertain: true, temporary });
  const b = await connectedBrowser({ selections: [selected], helperError: error }); prepareGuided(b, selected, method);
  await b.ui.startGuidedInstall();
  assert.deepEqual(b.permissionRuns, []); assert.deepEqual(b.events.filter(event => ['grant', 'appop'].includes(event[0])), []);
  assert.equal(b.nodes.get('installerResult').dataset.status, 'warning');
  assert.equal(b.ui.installer.pending.newInstall, true);
});

for (const method of ['standard', 'desay', 'sessionwriter']) test(`Successful ${method} recovery configures only after verifying the installed version`, async () => {
  const metadata = metadataFor(BETA), user = method === 'standard' ? 10 : 0;
  const b = await connectedBrowser({ user, installed: [{ ...metadata, user }] });
  b.ui.installer.pending = { method, metadata, user, serial: 'vehicle', temporary, newInstall: true };
  await b.ui.verifyPendingInstall();
  assert.deepEqual(b.permissionRuns, [{ packageName: BETA, user, connected: true }]);
  assert.deepEqual(b.events.filter(event => ['verified', 'configure'].includes(event[0])), [['verified', BETA, user], ['configure', BETA, user]]);
  assert.equal(b.ui.installer.pending, null); assert.equal(b.nodes.get('installerResult').dataset.status, 'success');
});

test('Failed or still uncertain recovery never grants permissions', async () => {
  for (const uncertain of [false, true]) {
    const b = await connectedBrowser({ pendingFailed: !uncertain, pendingError: uncertain ? new Error('Process still running') : null });
    b.ui.installer.pending = { method: 'desay', metadata: metadataFor(AGENT), user: 0, serial: 'vehicle', temporary, newInstall: true };
    await b.ui.verifyPendingInstall();
    assert.deepEqual(b.permissionRuns, []); assert.deepEqual(b.events.filter(event => ['grant', 'appop'].includes(event[0])), []);
    assert.equal(Boolean(b.ui.installer.pending), uncertain);
    assert.equal(b.nodes.get('installerResult').dataset.status, uncertain ? 'warning' : 'error');
  }
});

test('Recovery preserves permission policy for known updates and older attempts without prior state', async () => {
  for (const newInstall of [false, undefined]) {
    const metadata = metadataFor(AGENT), b = await connectedBrowser({ installed: [{ ...metadata, user: 0 }] });
    b.ui.installer.pending = { method: 'desay', metadata, user: 0, serial: 'vehicle', temporary, ...(newInstall === false ? { newInstall } : {}) };
    await b.ui.verifyPendingInstall();
    assert.deepEqual(b.permissionRuns, []); assert.equal(b.ui.installer.pending, null);
    assert.equal(b.nodes.get('installerResult').dataset.status, newInstall === false ? 'success' : 'warning');
    assert.equal(b.installed.has('0:' + AGENT), true);
  }
});

test('Pending persistence retains both true and false new-install decisions across reloads', async () => {
  for (const newInstall of [true, false]) {
    const storage = new Map(), adapter = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
    pending.savePendingInstall({ method: 'desay', metadata: metadataFor(AGENT), user: 0, serial: 'vehicle', temporary, newInstall }, adapter);
    const loaded = await browser(storage); assert.equal(loaded.ui.installer.pending.newInstall, newInstall);
    loaded.pagehide(); const reloaded = await browser(storage);
    assert.equal(reloaded.ui.installer.pending.newInstall, newInstall);
    assert.equal(pending.loadPendingInstall(adapter).newInstall, newInstall);
  }
});

for (const entry of ['guided', 'pending']) test(`${entry} handler refuses a device replaced while acquiring its lock`, async () => {
  const selected = selection(AGENT), replacement = { serial: 'another-vehicle' };
  const b = await connectedBrowser({ selections: [selected], replaceAdbOnLock: replacement, installed: entry === 'pending' ? [{ ...selected.metadata, user: 0 }] : [] });
  if (entry === 'guided') {
    prepareGuided(b, selected, 'standard');
    await b.ui.startGuidedInstall();
  } else {
    b.ui.installer.pending = { method: 'desay', metadata: selected.metadata, user: 0, serial: 'vehicle', temporary, newInstall: true };
    await b.ui.verifyPendingInstall();
    assert.equal(b.ui.installer.pending.serial, 'vehicle');
  }
  assert.equal(b.ui.state.adb, replacement);
  assert.deepEqual(b.deviceCalls, []); assert.deepEqual(b.calls, []); assert.deepEqual(b.permissionRuns, []);
  assert.deepEqual(b.events.filter(event => ['verify-attempt', 'recover', 'helper', 'grant', 'appop'].includes(event[0])), []);
  assert.equal(b.ui.state.operation, null); assert.equal(b.ui.installer.busy, false);
});

test('Unverified permissions can be retried after reconnecting without reinstalling the app', async () => {
  const selected = selection(BETA), options = { selections: [selected], user: 10, disconnectDuringPermissions: true };
  const b = await connectedBrowser(options); prepareGuided(b, selected, 'standard');
  await b.ui.startGuidedInstall();
  assert.equal(b.ui.installer.permissionRetries.length, 1);
  const retry = b.ui.installer.permissionRetries[0];
  assert.equal(retry.serial, 'vehicle'); assert.equal(retry.user, 10); assert.equal(retry.newInstall, true);
  assert.equal(retry.metadata.packageName, BETA); assert.equal(retry.metadata.versionCode, '42');
  assert.equal(b.nodes.get('installerPermissionsPending').hidden, false);
  assert.equal(b.nodes.get('installerRetryPermissions').disabled, true);
  options.disconnectDuringPermissions = false; b.ui.state.adb = b.adb; b.ui.state.user = 10;
  const before = b.events.length;
  await b.ui.retryInstalledPermissions();
  assert.deepEqual(b.events.slice(before).filter(event => ['install', 'verified', 'configure'].includes(event[0])), [['verified', BETA, 10], ['configure', BETA, 10]]);
  assert.equal(b.events.filter(event => event[0] === 'install').length, 1);
  assert.equal(b.permissionRuns.length, 2);
  assert.equal(b.ui.installer.permissionRetries.length, 0); assert.equal(b.ui.installer.pending, null);
  assert.equal(b.nodes.get('installerPermissionsPending').hidden, true);
  assert.equal(b.nodes.get('installerResult').dataset.status, 'success');
});

test('Permission retry refuses a different serial, Android user or installed version', async () => {
  for (const mismatch of ['serial', 'user', 'version']) {
    const selected = selection(AGENT), options = { selections: [selected], user: 10, disconnectDuringPermissions: true };
    const b = await connectedBrowser(options); prepareGuided(b, selected, 'standard');
    await b.ui.startGuidedInstall();
    assert.equal(b.ui.installer.permissionRetries.length, 1);
    options.disconnectDuringPermissions = false; b.ui.state.adb = b.adb; b.ui.state.user = 10;
    if (mismatch === 'serial') b.ui.state.adb = { serial: 'another-vehicle' };
    if (mismatch === 'user') b.ui.state.user = 11;
    if (mismatch === 'version') b.installed.get('10:' + AGENT).versionCode = '43';
    const before = b.events.length, callsBefore = b.deviceCalls.length;
    if (mismatch === 'version') await b.ui.retryInstalledPermissions();
    else await assert.rejects(b.ui.retryInstalledPermissions(), /mismo coche y usuario/i);
    assert.deepEqual(b.events.slice(before).filter(event => ['install', 'configure', 'grant', 'appop'].includes(event[0])), []);
    if (mismatch !== 'version') assert.equal(b.deviceCalls.length, callsBefore);
    assert.equal(b.permissionRuns.length, 1); assert.equal(b.ui.installer.permissionRetries.length, 1);
    assert.equal(b.events.filter(event => event[0] === 'install').length, 1);
    assert.equal(b.ui.state.operation, null); assert.equal(b.ui.installer.busy, false);
  }
});

test('A confirmed permission denial produces a warning without a retry request', async () => {
  const selected = selection(AGENT), b = await connectedBrowser({ selections: [selected], deniedPermission: 'android.permission.INSTALL_PACKAGES' }); prepareGuided(b, selected, 'standard');
  await b.ui.startGuidedInstall();
  assert.equal(b.nodes.get('installerResult').dataset.status, 'warning');
  assert.equal(b.ui.installer.permissionRetries.length, 0);
  assert.equal(b.nodes.get('installerPermissionsPending').hidden, true);
  assert.equal(b.nodes.get('installerRetryPermissions').disabled, true);
  const before = b.calls.length;
  await assert.rejects(b.ui.retryInstalledPermissions(), /mismo coche y usuario/i);
  assert.equal(b.calls.length, before); assert.equal(b.permissionRuns.length, 1);
});

test('Retry clears the pending request when Android confirms every state, including denied permissions', async () => {
  const selected = selection(AGENT), options = { selections: [selected], disconnectDuringPermissions: true };
  const b = await connectedBrowser(options); prepareGuided(b, selected, 'desay');
  await b.ui.startGuidedInstall();
  assert.equal(b.ui.installer.permissionRetries.length, 1);
  options.disconnectDuringPermissions = false; options.deniedPermission = 'android.permission.INSTALL_PACKAGES'; b.ui.state.adb = b.adb; b.ui.state.user = 0;
  await b.ui.retryInstalledPermissions();
  assert.equal(b.permissionRuns.length, 2); assert.equal(b.events.filter(event => event[0] === 'install').length, 1);
  assert.equal(b.ui.installer.permissionRetries.length, 0);
  assert.equal(b.nodes.get('installerPermissionsPending').hidden, true);
  assert.equal(b.nodes.get('installerResult').dataset.status, 'warning');
  assert(b.nodes.get('installerResultText').textContent.includes('10/11'));
  assert(b.nodes.get('installerLog').textContent.includes('SecurityException'));
});
