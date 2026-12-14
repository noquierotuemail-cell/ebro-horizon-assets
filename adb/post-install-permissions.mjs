import { quote, validPackage } from './core.mjs';
import { command } from './sessionwriter.mjs';

const permissions = names => Object.freeze(names.map(name => 'android.permission.' + name));
const profiles = Object.freeze({
  'com.ebro.horizon.agent': permissions([
    'WRITE_SECURE_SETTINGS', 'CHANGE_COMPONENT_ENABLED_STATE', 'INSTALL_PACKAGES',
    'DELETE_PACKAGES', 'FORCE_STOP_PACKAGES', 'READ_LOGS', 'READ_EXTERNAL_STORAGE',
    'WRITE_EXTERNAL_STORAGE', 'ACCESS_FINE_LOCATION',
  ]),
  'com.ebro.horizon.beta': permissions([
    'WRITE_SECURE_SETTINGS', 'READ_EXTERNAL_STORAGE', 'WRITE_EXTERNAL_STORAGE', 'ACCESS_FINE_LOCATION',
  ]),
});
const appOps = Object.freeze(['GET_USAGE_STATS', 'SYSTEM_ALERT_WINDOW']);
const LOG_LIMIT = 64000;
const DETAIL_LIMIT = 2000;
const clip = (value, limit = DETAIL_LIMIT) => String(value ?? '').slice(0, limit);
const describe = result => [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
const notify = (callback, text) => { try { callback(text); } catch {} };

function unrecognizedStderr(result) {
  return String(result.stderr ?? '').split(/\r?\n/).some(line => line.trim() && !/^WARNING: linker: .+$/.test(line.trim()));
}

export function hasPostInstallPermissions(packageName) {
  return typeof packageName === 'string' && Object.hasOwn(profiles, packageName);
}

function permissionState(result) {
  if (result.exitCode !== 0 || unrecognizedStderr(result)) return { status: 'unverified', detail: 'Android no ha permitido comprobar este permiso sin errores o avisos desconocidos.' };
  if (result.stdout === '0') return { status: 'granted', detail: 'Permiso concedido, confirmado por Android.' };
  if (result.stdout === '-1') return { status: 'denied', detail: 'Android confirma que este permiso no está concedido.' };
  return { status: 'unverified', detail: 'La respuesta de Android no permite confirmar este permiso.' };
}

function appOpState(result, name) {
  if (result.exitCode !== 0 || unrecognizedStderr(result)) return { status: 'unverified', detail: 'Android no ha permitido comprobar este acceso sin errores o avisos desconocidos.' };
  const packageModes = [], uidModes = [];
  for (const line of result.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
    const match = /^(Uid mode:\s*)?([A-Z_]+):\s*([a-z]+)(.*)$/.exec(line);
    if (!match || match[2] !== name || !/^(?:; (?:time|rejectTime|duration)=[^;\r\n]+)*(?: \(running\))?$/.test(match[4])) return { status: 'unverified', detail: 'La respuesta AppOps no permite confirmar este acceso.' };
    (match[1] ? uidModes : packageModes).push(match[3]);
  }
  if (uidModes.length > 1 || packageModes.length > 1 || (!uidModes.length && !packageModes.length)) {
    return { status: 'unverified', detail: 'Android no ha devuelto un modo AppOps inequívoco.' };
  }
  // AppOps checks a stored UID mode before the package mode. Never report a
  // package allow as effective when the UID still restricts the operation.
  const mode = uidModes[0] ?? packageModes[0];
  const scope = uidModes.length ? 'UID' : 'paquete';
  if (mode === 'allow') return { status: 'granted', detail: `Acceso permitido, confirmado por AppOps (${scope}).` };
  if (['ignore', 'deny', 'foreground'].includes(mode)) return { status: 'denied', detail: `AppOps mantiene el modo ${mode} para el ${scope}; no confirma acceso permanente.` };
  return { status: 'unverified', detail: `AppOps devuelve el modo ${mode}; no se ha confirmado allow.` };
}

// Readback covers the requested grants and AppOps modes, not every OEM policy
// or the application's ability to use all protected Android APIs.
/** Called only after the selected APK/version has been verified as installed. */
export async function applyPostInstallPermissions({ transport, packageName, user = 0, signal, onStage = () => {}, onLog = () => {} }) {
  if (typeof packageName !== 'string' || packageName.length > 255) throw new Error('Nombre de paquete no válido.');
  validPackage(packageName);
  if (!Number.isSafeInteger(user) || user < 0 || user > 2147483647) throw new Error('Usuario Android no válido.');
  if (!hasPostInstallPermissions(packageName)) return { status: 'skipped', packageName, user, results: [], diagnostic: '', summary: '' };
  if (typeof transport?.run !== 'function' || typeof transport?.current !== 'function') throw new Error('La conexión de instalación no es válida.');

  const requests = [
    ...profiles[packageName].map(name => ({ name, kind: 'permission' })),
    ...appOps.map(name => ({ name, kind: 'appop' })),
  ];
  const pkg = quote(packageName), results = [];
  let diagnostic = '', interrupted = '';
  const log = value => {
    const chunk = clip(value, 4096);
    diagnostic = (diagnostic + chunk).slice(-LOG_LIMIT);
    notify(onLog, chunk);
  };
  const run = async script => {
    signal?.throwIfAborted();
    log('$ ' + script + '\n');
    const result = await command(transport, script, { signal, timeout: 10000, check: false });
    signal?.throwIfAborted();
    if (!transport.current()) throw new Error('La conexión USB ha cambiado durante la configuración de permisos.');
    log(`Código ${result.exitCode}${describe(result) ? '\n' + clip(describe(result)) : ''}\n`);
    return result;
  };
  log(`Permisos tras la instalación: ${packageName} · Usuario Android ${user}\n`);
  for (const request of requests) {
    let outcome;
    if (interrupted) outcome = { status: 'unverified', detail: interrupted };
    else {
      try {
        notify(onStage, 'Configurando y comprobando permisos de la aplicación…');
        const name = quote(request.name);
        const grant = await run(request.kind === 'permission'
          ? `pm grant --user ${user} ${pkg} ${name}`
          : `appops set --user ${user} ${pkg} ${name} allow`);
        const check = await run(request.kind === 'permission'
          ? `dumpsys package check-permission ${name} ${pkg} ${user}`
          : `appops get --user ${user} ${pkg} ${name}`);
        outcome = request.kind === 'permission' ? permissionState(check) : appOpState(check, request.name);
        if (outcome.status !== 'granted') {
          outcome.detail = clip([outcome.detail, grant.exitCode !== 0 ? describe(grant) || `Concesión rechazada con código ${grant.exitCode}.` : '', check.exitCode !== 0 || unrecognizedStderr(check) ? describe(check) : ''].filter(Boolean).join('\n'));
        }
      } catch (error) {
        interrupted = clip('Comprobación de permisos interrumpida: ' + (error?.message || String(error)));
        outcome = { status: 'unverified', detail: interrupted };
        log(interrupted + '\n' + clip(describe(error || {})) + '\n');
      }
    }
    results.push({ ...request, ...outcome });
    log(`${request.name}: ${outcome.status} · ${outcome.detail}\n`);
  }
  const granted = results.filter(result => result.status === 'granted').length;
  const denied = results.filter(result => result.status === 'denied').length;
  const unverified = results.length - granted - denied;
  const summary = `Permisos y accesos concedidos: ${granted}/${results.length}.${denied ? ' Sin conceder: ' + denied + '.' : ''}${unverified ? ' Sin comprobar: ' + unverified + '.' : ''}`;
  log(summary + '\n');
  return { status: granted === results.length ? 'complete' : 'partial', packageName, user, results, diagnostic, summary };
}
