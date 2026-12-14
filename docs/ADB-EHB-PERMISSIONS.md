# Permisos automáticos de EHB tras una instalación nueva

HABRO WebADB configura los permisos de los paquetes exactos
`com.ebro.horizon.agent` y `com.ebro.horizon.beta` después de comprobar
que el paquete, la versión y los APK elegidos están instalados para el
usuario Android de la operación. El nombre del archivo no decide el perfil.

## Cuándo se ejecuta

- Solo en instalaciones nuevas para ese usuario Android. Antes de instalar,
  HABRO comprueba si el paquete ya existe. Las actualizaciones y las
  reinstalaciones sobre una aplicación existente conservan sus permisos.
- Se aplica al instalador guiado estándar, DesaySV y SessionWriter, y a
  Aplicaciones → Instalar APK, incluidos lotes y APK divididos.
- No se ejecuta tras un fallo, una cancelación previa o un resultado sin
  verificar. Si un intento pendiente se confirma posteriormente, se conserva
  la condición de instalación nueva. Los intentos Desay guardan esa condición
  junto con su seguimiento local. Los registros antiguos sin ese dato no
  conceden permisos automáticamente y muestran que la configuración falta.

La conexión ADB debe seguir disponible durante esta fase. Los permisos se
solicitan para el usuario de la instalación: el usuario elegido en estándar,
y el usuario 0 en los métodos auxiliares que lo exigen. Los permisos Android
de tipo `development` tienen alcance global según la implementación del sistema.

Si quedan permisos sin comprobar por una interrupción, la misma pestaña
conserva esa configuración inicial y ofrece **Reintentar permisos** al
reconectar el mismo coche y usuario. Antes de reintentarlos vuelve a verificar
el paquete, la versión y sus APK. Esta recuperación no reinstala la app ni
convierte las actualizaciones ordinarias en nuevas concesiones. Los rechazos
confirmados se muestran en el diagnóstico; no provocan reintentos automáticos.

## Perfiles

| Permiso / acceso | EHB Agent | EHB Beta |
| --- | --- | --- |
| `WRITE_SECURE_SETTINGS` | Sí | Sí |
| `CHANGE_COMPONENT_ENABLED_STATE` | Sí | — |
| `INSTALL_PACKAGES` | Sí | — |
| `DELETE_PACKAGES` | Sí | — |
| `FORCE_STOP_PACKAGES` | Sí | — |
| `READ_LOGS` | Sí | — |
| `READ_EXTERNAL_STORAGE` | Sí | Sí |
| `WRITE_EXTERNAL_STORAGE` | Sí | Sí |
| `ACCESS_FINE_LOCATION` | Sí | Sí |
| AppOps `GET_USAGE_STATS` | Sí | Sí |
| AppOps `SYSTEM_ALERT_WINDOW` | Sí | Sí |

Los permisos usan el prefijo `android.permission.` y `pm grant --user`.
AppOps utiliza `appops set --user ... allow`. `GET_USAGE_STATS` es el nombre
de la operación que también acepta el alias `android:get_usage_stats`.

## Comprobación y límites

Un código de salida cero no se considera prueba de concesión. Cada intento
va seguido de `dumpsys package check-permission PERMISO PAQUETE USUARIO`
(0 concedido, -1 denegado en AOSP 11), o de `appops get --user` para la
operación exacta. Si existe un modo de UID, prevalece sobre el modo del
paquete. No se modifica el UID compartido mediante `--uid`.

El registro distingue permisos concedidos, denegados y no comprobados.
Los rechazos del sistema no impiden intentar los siguientes permisos.
Una desconexión, cancelación, tiempo agotado o respuesta incompleta deja
los restantes sin comprobar. Una aplicación ya verificada como instalada
se muestra como instalada aunque sus permisos queden pendientes.

En Android 11 estándar, `CHANGE_COMPONENT_ENABLED_STATE`,
`INSTALL_PACKAGES`, `DELETE_PACKAGES` y `FORCE_STOP_PACKAGES` son
`signature|privileged`, sin `development`: `pm grant` no los concede
a una APK ordinaria. Se intentan también para observar el comportamiento
del firmware DesaySV, sin asumir que este elimina la restricción.
`WRITE_SECURE_SETTINGS` y `READ_LOGS` incluyen `development`; la APK
debe solicitar los permisos en su manifiesto. Los permisos de almacenamiento
y ubicación siguen sujetos a las políticas y al target SDK de Android.

Esta configuración no convierte una APK en aplicación del sistema ni
garantiza instalación silenciosa, ubicación en segundo plano o acceso
ilimitado al almacenamiento. En apps que apuntan a Android 11,
`WRITE_EXTERNAL_STORAGE` no aporta acceso adicional al almacenamiento.

Fuentes primarias:

- [Definiciones Android 11](https://github.com/aosp-mirror/platform_frameworks_base/blob/android-11.0.0_r1/core/res/AndroidManifest.xml).
- [Permisos modificables por PackageManager](https://github.com/aosp-mirror/platform_frameworks_base/blob/android-11.0.0_r1/services/core/java/com/android/server/pm/permission/BasePermission.java).
- [Comprobación de permisos](https://github.com/aosp-mirror/platform_frameworks_base/blob/android-11.0.0_r1/services/core/java/com/android/server/pm/PackageManagerService.java).
- [Consulta y precedencia de AppOps](https://github.com/aosp-mirror/platform_frameworks_base/blob/android-11.0.0_r1/services/core/java/com/android/server/appop/AppOpsService.java).
- [Almacenamiento en Android 11](https://developer.android.com/about/versions/11/privacy/storage).

## Validación

`node --test tests/*.test.mjs` incluye pruebas de la lista de paquetes,
usuarios, rechazos, comprobación posterior, AppOps, conexiones interrumpidas,
las entradas de instalación y la ruta protegida del módulo.
Estas pruebas simulan las respuestas de Android; la concesión efectiva en
un vehículo se confirma mediante el registro obtenido en esa instalación.
