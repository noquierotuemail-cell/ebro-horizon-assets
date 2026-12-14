// HABRO ADB assets. Authentication is enforced by the Worker before this function.
const paths = new Set([
  "/adb/app.js",
  "/adb/guided.mjs",
  "/adb/guided.css",
  "/adb/assets/habro-logo.svg",
  "/adb/assets/ota-10-toques.mp4",
  "/adb/assets/ota-9-toques-adb.mp4",
  "/adb/assets/ota-10-toques.jpg",
  "/adb/assets/ota-9-toques-adb.jpg",
  "/adb/ayuda.css",
  "/adb/ayuda.html",
  "/adb/codigo.css",
  "/adb/codigo.html",
  "/adb/codigo.js",
  "/adb/core.mjs",
  "/adb/habro.css",
  "/adb/index.html",
  "/adb/installer.css",
  "/adb/install-archive.mjs",
  "/adb/sessionwriter.mjs",
  "/adb/install-method.mjs",
  "/adb/desay-installer.mjs",
  "/adb/desay-helper.mjs",
  "/adb/pending-install.mjs",
  "/adb/post-install-permissions.mjs",
  "/adb/ota.html",
  "/adb/ota.js",
  "/adb/ota.css",
  "/adb/ota-embedded.css",
  "/adb/ota-embedded.mjs",
  "/adb/vendor/THIRD_PARTY_NOTICES.txt",
  "/adb/vendor/adb.js",
  "/adb/vendor/adb.js.LEGAL.txt",
  "/adb/vendor/scrcpy-LICENSE.txt",
  "/adb/vendor/scrcpy-server-v3.3.3",
  "/adb/vendor/sop6-sessionwriter.dex",
  "/adb/",
  "/adb/codigo",
  "/adb/ota",
  "/adb/ayuda",
  "/adb/index"
]);
const csp = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self'; frame-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

export async function serveAdb(request, env) {
  const url = new URL(request.url);
  if (url.protocol !== 'https:' || url.pathname === '/adb') {
    url.protocol = 'https:';
    if (url.pathname === '/adb') url.pathname = '/adb/';
    return Response.redirect(url.toString(), 308);
  }
  if (!paths.has(url.pathname)) return new Response('Not found', { status: 404, headers:{'Cache-Control':'no-store'} });
  const original = await env.ASSETS.fetch(request);
  const headers = new Headers(original.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Permissions-Policy', 'usb=(self), camera=(), microphone=(), geolocation=()');
  headers.set('Content-Security-Policy', url.pathname === '/adb/ota.html' || url.pathname === '/adb/ota' ? csp.replace("frame-ancestors 'none'", "frame-ancestors 'self'") : csp);
  headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  if (original.ok && /\.(?:mjs|js)$/.test(url.pathname)) headers.set('Content-Type', 'application/javascript; charset=utf-8');
  if (original.ok && url.pathname.endsWith('.mp4')) headers.set('Content-Type', 'video/mp4');
  if (original.ok && url.pathname.endsWith('.jpg')) headers.set('Content-Type', 'image/jpeg');
  headers.set('Cache-Control', 'private, no-store');
  return new Response(original.body, { status: original.status, statusText: original.statusText, headers });
}
