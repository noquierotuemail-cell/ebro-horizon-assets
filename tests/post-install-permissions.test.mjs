import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPostInstallPermissions, hasPostInstallPermissions } from '../adb/post-install-permissions.mjs';

const AGENT = 'com.ebro.horizon.agent';
const BETA = 'com.ebro.horizon.beta';
const permission = name => 'android.permission.' + name;

function vehicle(respond = () => ({}), { legacy = false } = {}) {
  const calls = [];
  let connected = true;
  const transport = {
    current: () => connected,
    async run(wrapped, options = {}) {
      assert.equal(options.check, false);
      assert(options.timeout > 0 && options.timeout <= 10000);
      options.signal?.throwIfAborted();
      const marker = /HABRO_EXIT_[a-f0-9]+/.exec(wrapped)?.[0];
      assert(marker, 'Every command must have a shell completion marker');
      const script = wrapped.split('\nhabro_exit_status=$?')[0];
      calls.push(script);
      const result = await respond(script, { disconnect() { connected = false; }, call: calls.length });
      let stdout = '';
      if (script.startsWith('dumpsys package check-permission ')) stdout = '0';
      if (script.startsWith('appops get ')) stdout = `${script.includes('GET_USAGE_STATS') ? 'GET_USAGE_STATS' : 'SYSTEM_ALERT_WINDOW'}: allow`;
      const status = result.status ?? 0;
      return {
        stdout: (result.stdout ?? stdout) + (result.noMarker ? '' : `\n${marker}:${status}\n`),
        stderr: result.stderr ?? '',
        exitCode: legacy ? null : status,
      };
    },
  };
  return { calls, transport };
}
const apply = (v, packageName = AGENT, options = {}) => applyPostInstallPermissions({ transport: v.transport, packageName, ...options });
const item = (report, name) => report.results.find(result => result.name === name || result.name === permission(name));

test('Agent grants and verifies its requested profile, for the captured Android user', async () => {
  const v = vehicle();
  const report = await apply(v, AGENT, { user: 10 });
  assert.equal(report.status, 'complete');
  assert.equal(report.user, 10);
  assert.equal(report.packageName, AGENT);
  assert.equal(report.results.length, 11);
  assert(report.results.every(result => result.status === 'granted'));
  const expected = ['WRITE_SECURE_SETTINGS', 'CHANGE_COMPONENT_ENABLED_STATE', 'INSTALL_PACKAGES', 'DELETE_PACKAGES', 'FORCE_STOP_PACKAGES', 'READ_LOGS', 'READ_EXTERNAL_STORAGE', 'WRITE_EXTERNAL_STORAGE', 'ACCESS_FINE_LOCATION'];
  assert.deepEqual(v.calls.filter(command => command.startsWith('pm grant ')).map(command => command.match(/'android\.permission\.([^']+)'$/)[1]), expected);
  assert(v.calls.filter(command => command.startsWith('pm grant ') || command.startsWith('appops ')).every(command => command.includes('--user 10')));
  assert(v.calls.filter(command => command.startsWith('dumpsys ')).every(command => command.endsWith("'com.ebro.horizon.agent' 10")));
  assert.equal(v.calls.filter(command => command.startsWith('appops set ')).length, 2);
  assert(v.calls.every(command => !command.includes('--uid')));
});

test('Beta only requests its own smaller profile and both app operations', async () => {
  const v = vehicle();
  const report = await apply(v, BETA);
  assert.equal(report.status, 'complete');
  assert.deepEqual(report.results.filter(result => result.kind === 'permission').map(result => result.name), ['WRITE_SECURE_SETTINGS', 'READ_EXTERNAL_STORAGE', 'WRITE_EXTERNAL_STORAGE', 'ACCESS_FINE_LOCATION'].map(permission));
  assert.deepEqual(report.results.filter(result => result.kind === 'appop').map(result => result.name), ['GET_USAGE_STATS', 'SYSTEM_ALERT_WINDOW']);
  assert(!v.calls.some(command => /INSTALL_PACKAGES|DELETE_PACKAGES|FORCE_STOP_PACKAGES|CHANGE_COMPONENT_ENABLED_STATE|READ_LOGS/.test(command)));
});

test('Only the exact allowed package identities may trigger commands', async () => {
  for (const packageName of ['com.example.app', 'com.ebro.horizon.agent.fake', 'com.ebro.horizon', 'constructor', 'toString']) {
    const v = vehicle();
    assert.equal(hasPostInstallPermissions(packageName), false);
    const report = await apply(v, packageName);
    assert.equal(report.status, 'skipped');
    assert.equal(report.results.length, 0);
    assert.equal(v.calls.length, 0);
  }
  assert.equal(hasPostInstallPermissions(AGENT), true);
  assert.equal(hasPostInstallPermissions(BETA), true);
});

test('Invalid package or Android user cannot reach the shell', async () => {
  for (const options of [{ packageName: AGENT + '; id' }, { packageName: {} }, { user: -1 }, { user: '0' }, { user: 1.5 }, { user: NaN }, { user: Number.MAX_SAFE_INTEGER + 1 }]) {
    const v = vehicle();
    await assert.rejects(applyPostInstallPermissions({ transport: v.transport, packageName: AGENT, ...options }));
    assert.equal(v.calls.length, 0);
  }
});

test('A protected permission rejection does not prevent subsequent grants and checks', async () => {
  const v = vehicle(command => {
    if (command.includes('INSTALL_PACKAGES')) return command.startsWith('pm grant ')
      ? { status: 1, stderr: 'SecurityException: Permission is not a changeable permission type' }
      : { stdout: '-1' };
    return {};
  });
  const report = await apply(v);
  assert.equal(report.status, 'partial');
  assert.equal(item(report, 'INSTALL_PACKAGES').status, 'denied');
  assert.equal(item(report, 'ACCESS_FINE_LOCATION').status, 'granted');
  assert.equal(item(report, 'SYSTEM_ALERT_WINDOW').status, 'granted');
  assert.equal(v.calls.length, 22);
  assert.match(report.diagnostic, /not a changeable permission type/);
});

test('A successful grant command cannot hide that Android still reports permission denied', async () => {
  const v = vehicle(command => command.startsWith('dumpsys ') && command.includes('WRITE_SECURE_SETTINGS') ? { stdout: '-1' } : {});
  const report = await apply(v, BETA);
  assert.equal(report.status, 'partial');
  assert.equal(item(report, 'WRITE_SECURE_SETTINGS').status, 'denied');
  assert.equal(item(report, 'ACCESS_FINE_LOCATION').status, 'granted');
});

test('An already granted permission is accepted only after readback, even if the grant command rejects it', async () => {
  const v = vehicle(command => command.startsWith('pm grant ') ? { status: 1, stderr: 'Permission is already fixed' } : {});
  const report = await apply(v, BETA);
  assert.equal(report.status, 'complete');
  assert(report.results.every(result => result.status === 'granted'));
  assert.equal(v.calls.filter(command => command.startsWith('dumpsys ')).length, 4);
});

test('Only an exact, successful permission readback is proof of a grant', async () => {
  for (const response of [{ stdout: 'granted' }, { stdout: '0\nSecurityException: failed' }, { stdout: '' }, { stdout: '0', status: 1 }, { stdout: '0', stderr: 'java.lang.SecurityException: Package not available' }]) {
    const v = vehicle(command => command.startsWith('dumpsys ') && command.includes('WRITE_SECURE_SETTINGS') ? response : {});
    const report = await apply(v, BETA);
    assert.equal(item(report, 'WRITE_SECURE_SETTINGS').status, 'unverified');
    assert.equal(report.status, 'partial');
    assert.equal(item(report, 'READ_EXTERNAL_STORAGE').status, 'granted');
  }
});

test('A UID AppOps restriction overrides an allowed package mode', async () => {
  const v = vehicle(command => command.startsWith('appops get ') && command.includes('GET_USAGE_STATS')
    ? { stdout: 'Uid mode: GET_USAGE_STATS: ignore\nGET_USAGE_STATS: allow; time=+1s ago' } : {});
  const report = await apply(v, BETA);
  assert.equal(item(report, 'GET_USAGE_STATS').status, 'denied');
  assert.equal(item(report, 'SYSTEM_ALERT_WINDOW').status, 'granted');
  assert.equal(report.status, 'partial');
});

test('The effective UID allow mode can be verified without a package allow line', async () => {
  const v = vehicle(command => command.startsWith('appops get ')
    ? { stdout: `Uid mode: ${command.includes('GET_USAGE_STATS') ? 'GET_USAGE_STATS' : 'SYSTEM_ALERT_WINDOW'}: allow` } : {});
  const report = await apply(v, BETA);
  assert.equal(report.status, 'complete');
});

test('AppOps timing fields and running suffix do not hide the requested mode', async () => {
  for (const suffix of ['; time=+1s ago; rejectTime=+2s ago; duration=+1s', ' (running)', '; time=+1s ago (running)']) {
    const v = vehicle(command => command.startsWith('appops get ')
      ? { stdout: `${command.includes('GET_USAGE_STATS') ? 'GET_USAGE_STATS' : 'SYSTEM_ALERT_WINDOW'}: allow${suffix}` } : {});
    assert.equal((await apply(v, BETA)).status, 'complete');
  }
});

test('An AppOps set rejection still checks the already configured effective mode', async () => {
  const v = vehicle(command => command.startsWith('appops set ') ? { status: 1, stderr: 'Operation restricted by firmware' } : {});
  assert.equal((await apply(v, BETA)).status, 'complete');
  assert.equal(v.calls.filter(command => command.startsWith('appops get ')).length, 2);
});

test('Unknown, misleading and ambiguous AppOps responses cannot be reported as allowed', async () => {
  for (const stdout of ['No operations.', 'CAMERA: allow', 'GET_USAGE_STATS: default', 'GET_USAGE_STATS: allow\nGET_USAGE_STATS: ignore', 'Uid mode: GET_USAGE_STATS: mystery\nGET_USAGE_STATS: allow', 'Error: allow failed', 'GET_USAGE_STATS: allow; operation failed', 'GET_USAGE_STATS: allow\nUid mode: GET_USAGE_STATS: allow\nUid mode: GET_USAGE_STATS: ignore']) {
    const v = vehicle(command => command.startsWith('appops get ') && command.includes('GET_USAGE_STATS') ? { stdout } : {});
    const report = await apply(v, BETA);
    assert.notEqual(item(report, 'GET_USAGE_STATS').status, 'granted', stdout);
    assert.equal(report.status, 'partial');
  }
});

test('Readback tolerates identifiable linker warnings but never errors or unexplained stderr', async () => {
  const benign = vehicle(command => /^(?:dumpsys|appops get) /.test(command) ? { stderr: 'WARNING: linker: app_process: unused DT entry: type 0x6ffffef5 arg 0x1234\n' } : {});
  assert.equal((await apply(benign, BETA)).status, 'complete');
  for (const stderr of ['java.lang.SecurityException: Permission Denial', 'Error: no service available', 'unrecognized OEM diagnostic']) {
    const v = vehicle(command => command.startsWith('appops get ') && command.includes('GET_USAGE_STATS') ? { stderr } : {});
    const report = await apply(v, BETA);
    assert.equal(item(report, 'GET_USAGE_STATS').status, 'unverified');
    assert.equal(report.status, 'partial');
  }
});

test('Legacy shells need their marker even for apparently successful output', async () => {
  const complete = vehicle(() => ({}), { legacy: true });
  assert.equal((await apply(complete, BETA)).status, 'complete');
  const incomplete = vehicle(command => command.startsWith('dumpsys ') ? { stdout: '0', noMarker: true } : {}, { legacy: true });
  const report = await apply(incomplete, BETA);
  assert.equal(report.status, 'partial');
  assert(report.results.every(result => result.status === 'unverified'));
  assert.equal(incomplete.calls.length, 2);
});

test('Disconnect and timeout stop subsequent commands but preserve a partial permission report', async () => {
  for (const reason of ['disconnect', 'timeout']) {
    const v = vehicle((command, control) => {
      if (control.call === 3) {
        if (reason === 'disconnect') control.disconnect();
        throw new Error(reason === 'disconnect' ? 'USB desconectado' : 'El comando no ha respondido a tiempo.');
      }
      return {};
    });
    const report = await apply(v, BETA);
    assert.equal(report.status, 'partial');
    assert.equal(report.results[0].status, 'granted');
    assert(report.results.slice(1).every(result => result.status === 'unverified'));
    assert.equal(v.calls.length, 3);
  }
});

test('Cancellation before or during permission setup is a partial report, never a successful setup', async () => {
  for (const initially of [true, false]) {
    const controller = new AbortController();
    if (initially) controller.abort(new DOMException('Cancelado', 'AbortError'));
    const v = vehicle((command, control) => {
      if (!initially && control.call === 1) controller.abort(new DOMException('Cancelado', 'AbortError'));
      return {};
    });
    const report = await apply(v, BETA, { signal: controller.signal });
    assert.equal(report.status, 'partial');
    assert(report.results.every(result => result.status === 'unverified'));
    assert.equal(v.calls.length, initially ? 0 : 1);
  }
});

test('The diagnostic stays bounded and hooks cannot erase a verified permission result', async () => {
  const v = vehicle(command => command.startsWith('pm grant ') ? { stderr: 'warning '.repeat(20000) } : {});
  const report = await apply(v, AGENT, { onLog() { throw new Error('UI logger failed'); }, onStage() { throw new Error('UI progress failed'); } });
  assert.equal(report.status, 'complete');
  assert(report.diagnostic.length <= 64000);
  assert(report.results.every(result => result.detail.length <= 2000));
});
