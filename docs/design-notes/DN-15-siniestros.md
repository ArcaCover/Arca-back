# DN-15 — Siniestros (claims) de punta a punta

Fecha: 2026-12-30. Estado: aprobado por Jesús el 2026-12-31.

Fuentes, en este orden de autoridad:

1. Las respuestas de Jesús del 2026-12-30 (§3).
2. `ARCA_Claims_Spec_CIO.md` (el «spec»): define el proceso.
3. `ARCA_Claims_Plan_Completo.md` (el «plan»): define cómo se construye y qué tiene que quedar andando.

Este documento no repite las tablas del spec: dice qué se agrega, qué se resuelve y cómo se construye. Lo marcado
**[criterio]** lo decidió quien implementa, no el founder, y se puede cambiar.

## 1. Qué se quiere y por qué

Una firma con póliza entra a la plataforma, reporta un siniestro, lo sigue, aporta lo que se le pide y recibe la
decisión. Arca lo gestiona por dentro con registro auditable de todo. Tiene que quedar desplegado y funcionando en
producción, no como prototipo.

**Objetivos**

- El recorrido completo funciona en producción, con correos reales y documentos reales.
- Lo interno (reserva, notas, análisis de cobertura, montos, log) no puede llegar a la firma: son tipos distintos.
- El contenido de un siniestro solo lo leen el handler asignado y el `claims_lead`. Lo hace cumplir el back.
- Las pantallas son sencillas, con los tokens, componentes y tono actuales de la web.

**Fuera de alcance:** lo que lista el §7 del spec. Además: antivirus de los archivos, segundo factor para el personal de
Arca y el canal para el *work product* de la firma (espera al abogado).

**Lo que lo convertiría en un fracaso aunque «funcione»:** que se filtre contenido confidencial; que una firma con la
póliza recién vencida no pueda reportar; que un caso quede trabado sin salida; que algo se niegue solo; que aparezca en
pantalla lenguaje provisional o datos falsos.

## 2. Caminos considerados

| Decisión | Elegido | Alternativa y por qué no |
|---|---|---|
| Archivos | Bucket privado de Supabase Storage, detrás de una interfaz `DocumentStore` | S3: exige cambiar dos políticas IAM como administrador, credenciales para el contenedor (hoy no llega al rol de la instancia) y un `cdk deploy` |
| Subida | A través de la API, que revisa permiso, tamaño y firma real del archivo antes de guardar | URL firmada de subida: dura 2 horas fijas y el archivo entra sin revisar |
| Máquina de estados | Tabla de transiciones en la base y RPC `security definer`; la API solo tiene `SELECT` | Reglas solo en TypeScript: un error o un script podría escribir `state` a mano |
| Consola | Ruta propia `/app/admin/claims/[id]` | Pestaña en `/app/admin`: esa página solo admite administradores de plataforma y sus pestañas no tienen enlace |
| Publicación | Rama de integración; al front le toca antes que al back | Varios PR a `main`: serían varios despliegues del back antes del front |

Jesús aceptó los recomendados el 2026-12-30.

## 3. Decisiones del founder (2026-12-30)

1. Se agregan los movimientos que faltaban en la tabla de estados (§4).
2. La decisión lleva dos textos: `decision_reason`, interno, y `decision_message`, obligatorio, que lee la firma. El
   lead aprueba los dos juntos.
3. Tras una negación, owner o admin puede pedir revisión **una vez por siniestro**, dentro de 30 días calendario y con
   un motivo corto. El caso vuelve solo a `triage`.
4. La prueba en producción se hace con la organización que ya tiene la póliza `ARCA-FL-2026-000001`. El caso queda
   guardado para siempre.
5. Jesús y Juan José tienen `claims_handler` y `claims_lead`.
6. El rol `underwriter` se prueba con `jg.delgado@unillanos.edu.co`.
7. Donde los documentos se contradicen:
   - `arca_admin` no lee contenido salvo que también sea `claims_lead`;
   - los recordatorios son tres (−2, 0 y +3 días);
   - `reported_at` se sella en el primer envío, también en las circunstancias, y no cambia al convertirlas;
   - el cierre es automático (30 días para `resolved`, valor ajustable);
   - «Resolved» se notifica aunque no se haya pagado nada, y solo lo marca una persona;
   - la retención la escribe operaciones en cada caso, y la fecha retroactiva se revisa a mano;
   - la campana muestra solo avisos reales;
   - no se puede borrar una organización con un siniestro abierto.

## 4. Máquina de estados

Valen las 19 filas del spec §1.1, más estas:

| # | De → A | Actor | Condición |
|---|---|---|---|
| N1 | `coverage_review` → `info_requested` | Handler o lead | Igual que la fila 5 |
| N2 | `investigation` → `info_requested` | Handler o lead | Igual que la fila 5 |
| N3 | `decision_pending` → `coverage_review` | Lead | Devuelve la propuesta, con nota obligatoria |
| N4 | `info_requested` → `triage` | Handler o lead | Nota obligatoria: por qué sigue sin la respuesta, o cómo se recibió |
| N5 | `triage` → `circumstance_noted` | Handler o lead | La categoría confirmada es third-party y no hay demanda |
| N6 | `denied` → `triage` | Owner o admin | Pedir revisión (§3.3) |
| N7 | `circumstance_noted` → `triage` | Handler o lead | Nota obligatoria. Reporte mal clasificado o que ya exige gestión |
| N8 | `settlement_agreed` o `payment_pending` → `response_active` | Lead | Nota obligatoria. Corregir un monto; el anterior queda en el historial |
| N9 | `resolved` → `reopened` → `triage` | Lead | Igual que la fila 19, sin esperar al cierre automático |
| N10 | `denied` → `reopened` → `triage` | Lead | Nota obligatoria. Corregir una denegación aprobada por error (Jesús, 2026-12-31) |

N7, N8 y N9, y los pedidos de información tras aceptar (abajo), los propuso la revisión del diseño y Jesús los aprobó el
2026-12-31.

Reglas:

- **Envío.** `draft` → `submitted` → `acknowledged` → `triage` ocurre en una sola transacción con tres filas de log. La
  2b termina en `circumstance_noted`. Al enviar se sellan `reported_at` y el número de caso; los borradores no tienen
  número.
- **`other`** entra como `submitted`. El handler fija la categoría confirmada en `triage`; la que eligió la firma se
  conserva aparte.
- **Respuesta a un pedido de información:** siempre vuelve a `triage` (fila 6), aunque el pedido saliera de otra etapa.
  Lo ya capturado no se borra.
- **Pedido de información tras aceptar.** En `response_active` el handler o el lead puede pedir facturas u otros
  documentos de terceros **sin cambiar el estado**: la firma sigue viendo «Covered — in progress», con el pedido y su
  fecha límite en el detalle. Lleva los mismos recordatorios; al vencer solo avisa a Arca, sin `on_hold`.
- **Aprobación equivocada:** el lead registra el acuerdo que corresponda o lleva el caso a `resolved` y lo reabre (N9).
  Una denegación se reabre directamente (N10), sin gastar la revisión de la firma ni esperar al cierre.
  La decisión nueva se comunica como otra decisión; la anterior no se borra.
- Un caso de una organización borrada no se reabre.
- **Caso abierto** es todo el que no esté en `draft`, `withdrawn` o `closed`. Incluye las circunstancias: para borrar la
  organización, la firma tiene que retirarlas antes. **[criterio]**
- **`on_hold`** es una marca con fecha sobre `info_requested`, no un estado. La firma sigue viendo «Action needed» y
  puede responder. Se quita al salir de `info_requested`.
- **`reopened`** es de paso: `closed`, `resolved` o `denied` → `reopened` → `triage` en la misma transacción. Etiqueta: «Under review».
- **Retirar:** desde `draft`, `circumstance_noted` y todo estado anterior a `decision_pending`. Es definitivo, y el
  diálogo lo advierte.
- **Convertir una circunstancia:** owner, admin, handler o lead, con los datos y el documento de la demanda. Sigue la
  misma cadena automática hasta `triage`.
- **Decisión.** El handler propone (resultado, razón interna, mensaje para la firma); el caso sigue en
  `decision_pending`. El lead aprueba o devuelve. El log guarda `proposed_by`, `approved_by` y `self_approved`, que
  calcula la base.
- **Filas 12 a 15:** el handler asignado o un lead.
- Un siniestro cubierto que termina sin nada que pagar pasa por un acuerdo de 0 y su `outcome` lo dice.
- **Los campos obligatorios** de cada etapa se exigen al salir de ella, no al entrar. La reserva se exige para salir de
  `coverage_review`.
- Todo movimiento comprueba la `revision` del caso: si alguien lo cambió antes, responde conflicto y no pisa nada.

## 5. Permisos

**Firma.** Permisos nuevos en el contrato: `claims.open`, `claims.withdraw`, `claims.contribute`, `claims.read_detail`.
Owner y admin tienen los cuatro; member, solo `claims.contribute`; viewer, ninguno. Convertir y pedir revisión usan
`claims.open`. El estado se ve con `org.read`.

- Member y viewer reciben un tipo reducido: número, etiqueta y fecha. El member ve además lo pedido y su fecha límite,
  puede responder y ve el nombre de lo que subió, pero no puede abrirlo.
- Ser `claim_contact` no da acceso: esa persona recibe correos, y avisos dentro de la app solo si es miembro.
- Las rutas de siniestros **no** exigen acceso pagado. Con ese filtro, una firma con la póliza vencida recibiría un 402
  justo durante el ERP. Por lo mismo tampoco lo exigen listar los miembros, cambiar un rol, quitar a un miembro ni revocar
  una invitación: quien dejó la firma no puede seguir leyendo sus siniestros. Invitar sí lo exige.
- Puede abrir un siniestro una organización con al menos una póliza emitida, aunque esté vencida. Sin ninguna, no.

**Arca.** Tabla nueva `arca_ops_roles`, con varios roles por persona, que se dan con un script auditado.

| | Handler asignado | Otro handler | Lead | Underwriter | `arca_admin` |
|---|---|---|---|---|---|
| Ver la cola sin contenido | ✓ | ✓ | ✓ | ✗ | ✓ |
| Leer el contenido y los documentos | ✓ | ✗ | ✓ | ✗ | ✗ |
| Mover el caso | ✓ | ✗ | ✓ | ✗ | ✗ |
| Aprobar, devolver, reabrir, reasignar | ✗ | ✗ | ✓ | ✗ | ✗ |
| Ver existencia y monto | — | — | — | ✓ | ✓ |

- Un handler puede tomar un caso sin asignar; reasignar es del lead. Quien deja de estar asignado pierde el acceso.
- La cola sin contenido trae número, etiqueta interna, fecha, plazos, banderas y asignado; no trae la descripción ni la
  contraparte.
- El underwriter ve número de caso, número de póliza, fecha de reporte, abierto o cerrado, y el monto acordado o, si no
  hay, la reserva.
- `arca_admin` es el `platform_admins` que ya existe. Hoy no lo tiene nadie, y siniestros no lo necesita para operar.
- `/me` lleva `opsRoles`, opcional y solo para quien tiene alguno. Si no se pueden leer, `/me` responde sin ellos y sigue
  diciendo `claimsEnabled`: el lado de la firma no depende de los roles.

## 6. Datos

Una migración nueva, sin tocar las tablas de scans ni los esquemas `storage` y `auth` (pilot y las pruebas no los
tienen).

- `insurance_claims`, `claim_transition_log` (solo se agrega), `insurance_claim_transitions` (los movimientos
  permitidos, como datos), `insurance_claim_proposals`, `insurance_claim_info_requests` e `insurance_claim_info_items`,
  `insurance_claim_documents`, `insurance_claim_document_access` (solo se agrega), `insurance_claim_events` (interno,
  solo se agrega: asignación, reserva, notas, comunicaciones, corrección de póliza), `arca_ops_roles`,
  `claim_notifications`, `claim_email_outbox` e `insurance_claim_settings`.
- RLS en todas, sin políticas, con todo revocado; `service_role` solo tiene `SELECT` y ejecuta RPC. Un trigger impide
  borrar, mover fuera de la tabla y cambiar `reported_at`.
- Cada RPC bloquea la fila y escribe en una transacción el cambio, el log, los avisos y los correos por enviar.
- Número de caso: `ARCA-CLM-{año}-{6 dígitos}`, desde una secuencia. **[criterio]**
- **Nombres.** «Claim» ya significa en el código el ticket que guarda un análisis (`POST /claims`, `claim_tickets`). Los
  tipos nuevos son `InsuredClaim*` y `OpsClaim*`; las rutas, `/orgs/:id/claims` y `/admin/claims`.
- **Actividad de la firma.** Muestra toda fila de `audit_log` de su organización. Por eso los eventos de siniestros
  **no** se escriben ahí, y una prueba lo comprueba. Dar o quitar un rol sí se audita, sin organización.

**Póliza y plazos**

- El caso se liga a la póliza vigente el día del envío (Nueva York); si no hay, a la última que terminó. Operaciones
  puede corregirla en `triage`. Se copian al caso el nombre asegurado y el número de póliza. **[criterio]**
- `effective_to` ya es el primer día sin cobertura. `out_of_period` se marca desde `effective_to` + 60 días.
- `late_notice`: más de 30 días calendario entre `awareness_date` y el envío. Una fecha futura se rechaza.
- `within_retro`: «Met», «Not met» o «No retroactive date on this policy».
- Pagadero = indemnización + defensa + primera parte − retención. La retención no puede superar indemnización + defensa
  (spec §9.4). Pasar del límite de la póliza exige una nota; no se recorta solo. **[criterio]**
- `disbursement_enabled` y `payment_executed` están fijos en `false` por una restricción de la base. No hay ningún
  código de pago detrás.
- Días hábiles: lunes a viernes sin los festivos federales de EE. UU. Las 24 horas son de reloj. **[criterio]**
- Los números ajustables (30, 60, 5, 10, ventanas, límites) viven en una configuración propia con versión, y cada caso
  guarda la suya.
- Una organización puede abrir 30 borradores y enviar 30 reportes en 24 horas; pasado eso, 429. Cada reporte gasta un número
  de caso y escribe al correo que nombre. **[criterio]**

**SLAs** **[criterio en qué detiene cada reloj]**

| Reloj | Se detiene cuando | Al vencer |
|---|---|---|
| Atención humana, 1 día hábil | Se asigna un handler | Aviso a los leads |
| Posición de cobertura, 5 días hábiles, o 24 h si hay plazo de corte o regulador | El caso sale de `coverage_review` hacia `investigation` o `decision_pending`. Se pausa en `info_requested` | Aviso a los leads |
| Respuesta de la firma, 10 días hábiles por defecto | La firma responde | Recordatorios −2, 0 y +3; `on_hold` al día siguiente y aviso interno |
| Actualización de estado, 10 días hábiles | Hay un cambio de estado o una comunicación registrada | Bandera interna |

Una circunstancia no tiene relojes. Si trae un plazo de corte o regulador, los leads reciben un aviso inmediato y pueden
pasarla a `triage` (N7).

## 7. Documentos

- Tipos: PDF, DOCX, JPEG y PNG; 20 MB por archivo. Se comprueba la firma del archivo, no solo la extensión. **[criterio]**
- Cantidad: la firma, 10 en el reporte, 10 desde que lo envió y 10 por cada pedido de información, donde se guarda un lugar para
  cada documento que falta; Arca, 50 por caso. **[criterio]**
- En el FNOL solo se sube el documento de la contraparte. En una respuesta, el handler marca cada punto como «respuesta
  escrita» o «documento de un tercero»; solo el segundo acepta archivo. La pantalla pide no subir material de trabajo
  de la firma.
- Ruta del objeto aleatoria. El enlace firmado dura 5 minutos y se emite al abrir. La fila de acceso se escribe antes:
  sin fila no hay enlace. Lo que se registra es cada enlace emitido, no cada uso dentro de esos minutos.
- Un documento se puede quitar solo mientras el caso es borrador.
- Retención: el borrado queda construido y probado, con el plazo sin definir. Sin plazo no borra nada. Borra el archivo
  y conserva la fila con `purged_at`. El plazo cuenta desde lo último entre el cierre del caso y el fin de la póliza. En un
  borrador nunca enviado, desde su último cambio o archivo. **[criterio]**
- El proxy limita hoy todo a 32 KB. Se abren dos excepciones: 21 MB en las rutas de subida y 512 KB en los comandos de
  Arca y las respuestas de la firma, cuyos textos pueden pasar de 32 KB. El despliegue tiene que recrear el proxy.
  Producción y pilot comparten el Caddy de producción, así que pilot no sirve para ensayarlo: se prueba en
  local con la misma imagen de Caddy y se comprueba en producción con `CLAIMS_ENABLED=false`, antes de encender.
- El bucket se crea con un script aparte. Solo si `CLAIMS_ENABLED=true`, la API comprueba al arrancar que es privado y que
  puede leer las tablas de siniestros; si no, no arranca.

## 8. Avisos

- Los ocho eventos del spec §5. El owner recibe siempre los que van a la firma; los admins, si se activa un interruptor
  por organización, apagado por defecto. **[criterio]**
- El correo lleva número de caso, qué pasó, fecha límite y un enlace que pide iniciar sesión. Nunca el contenido, la
  decisión ni un enlace a documentos. **[criterio]**
- Los correos se guardan en la base en la misma transacción y se reintentan. Hoy uno que falla se pierde.
- La campana pasa a mostrar avisos reales con estado de leído. Las alertas de ejemplo se quedan en Monitoring, donde ya
  están marcadas como ejemplo.
- Cada persona ve solo los avisos de las organizaciones a las que sigue perteneciendo; los de Arca, solo mientras tenga un rol de
  siniestros.
- Un temporizador en el proceso de la API, cada 5 minutos, manda recordatorios (desde las 9:00 de Nueva York), marca
  `on_hold`, avisa los SLA, cierra casos, reintenta correos y corre la retención. Lo ya enviado queda en la base, así
  que un despliegue no repite ni pierde nada.

## 9. Pantallas

**Firma:** `/app/claims` (lista), `/app/claims/new` (formulario corto con la línea de transparencia del §3.2 encima) y
`/app/claims/[id]` (estado, qué se necesita ahora, documentos, contacto, su línea de tiempo, mensaje de la decisión,
retirar, convertir y pedir revisión). Botón en el panel principal, en la barra lateral y junto a la póliza, siempre fuera
del filtro de pago. Reemplaza el cajón de ejemplo «Report an incident» de `/app/coverage`.

```
Claims                                   [Report an incident]
┌───────────────────────────────────────────────────────────┐
│ ARCA-CLM-2027-000001   Action needed      Reported Jan 4  │
│ ARCA-CLM-2027-000002   Logged             Reported Jan 9  │
└───────────────────────────────────────────────────────────┘
```

**Arca:** `/app/admin/claims` (cola con filtros, banderas y plazos) y `/app/admin/claims/[id]` (controles de estado,
checklist de cobertura, reserva, investigación, decisión, comunicaciones, pago con «Disbursement disabled — no carrier»
y log completo). El underwriter ve una tabla aparte. Se ajusta el guard del layout, que hoy solo deja entrar a una
persona sin organización a la ruta exacta `/app/admin`.

Fechas de siniestros en hora de Nueva York. Texto en inglés, componentes y tokens actuales, esqueletos al cargar.

## 10. Modos

- **Mock:** firma sembrada con póliza, un usuario por cada rol de operaciones y una acción de depuración que adelanta el
  reloj y corre el temporizador.
- **Pilot:** siniestros, documentos y correos en memoria, con una póliza sembrada. No prueba Storage ni correo reales, y
  hasta que producción lleve el proxy nuevo solo acepta archivos de menos de 32 KB.
- **Base de datos y Storage reales** se ensayan en un Supabase local (`supabase start`, requiere Docker), que incluye
  Storage. El ensayo no usa «Arca-base»: es el proyecto de producción, y los casos no se pueden borrar.
  La API lo hace cumplir: `live-debug` con proveedores reales y siniestros encendidos solo arranca con un `SUPABASE_URL` local.
- **Dev** responde desde una grabación: no tendrá siniestros hasta volver a grabarla.

## 11. Orden de publicación

Todo el back va en `feat/claims` y todo el front en su propia rama. Nada llega a `main` antes de su turno.

1. Contrato completo en la rama del back y tag `contracts-v0.8.0-dev.1`. Si cambia, `-dev.2`, y así.
2. Construcción en paralelo de back y front contra ese tag, con revisión independiente de cada pieza.
3. Ensayo en Supabase local y en pilot.
4. Tag final `contracts-v0.8.0`, desde el último commit de la rama del back. Es una excepción a la regla de publicar la
   final al fusionar, porque el front sale antes; ya se hizo así con la 0.6.0. Los tags se publican desde la máquina de
   Jesús.
5. **Front a producción.** Mientras el back no diga `claimsEnabled` en `/me` (campo opcional), la entrada no se muestra.
6. **Migración** en producción con `npm run db:push`.
7. **Back a producción** con `CLAIMS_ENABLED=false`; desde su contenedor se crea el bucket (runbook §10), y después un PR pequeño lo
   enciende. Volver atrás es apagarlo.
8. Roles y prueba en producción. Después queda encendido para toda organización con póliza emitida; hoy es una sola.
9. `CLAUDE.md` y `docs/ESTADO.md` de los dos repos, incluida la regla del front que decía que un member no aporta
   evidencia.

## 12. Cómo se comprueba

**En producción:** la firma reporta con un documento, Arca pide información, la firma responde, Arca propone y aprueba,
y la firma lee la decisión y recibe los correos. El underwriter no puede leer el contenido. El documento no abre por
ruta pública, sin firma ni con un enlace vencido.

**Solo en pruebas y mock, y así se informará:** recordatorios, `on_hold`, vencimientos, cierre automático y borrado.

**Pruebas automáticas:** cada movimiento permitido y cada uno rechazado; las dos tablas de permisos; aislamiento entre
organizaciones; acceso a documentos; que nada interno aparezca en la respuesta a la firma ni en su actividad; y la misma
suite sobre la versión en memoria y la de base de datos.

## 13. Personas y cuentas

| Para | Cuenta | Estado en producción |
|---|---|---|
| Firma de la prueba (owner) | `jvelasquez@arcacover.com` | Existe; es el único miembro de esa organización |
| Handler y lead (Jesús) | `jesusdel1611@gmail.com` | Existe |
| Handler y lead (Juan José, CEO) | `jvelasquez@arcacover.com` | Existe; es la misma cuenta que la firma de la prueba |
| Underwriter de prueba | `jg.delgado@unillanos.edu.co` | No existe. Hay que crearla, y su dueño tiene que entrar una vez con el código. El rol se quita al terminar |

En la prueba, el owner actúa como firma y Jesús como Arca: propone y aprueba, así que el log mostrará
`self_approved = true`. Si el owner prefiere no participar, puede invitar a Jesús como admin de la organización.

## 14. Riesgos que se aceptan o quedan abiertos

- **Supabase está en el plan gratuito.** Se pausa tras una semana sin actividad, no tiene copias de seguridad
  automáticas y da 1 GB para archivos (<https://supabase.com/pricing>, leído el 2026-12-30). Para construir y probar
  alcanza. Antes de la primera firma real conviene el plan Pro (desde 25 USD al mes), y aun así las copias de la base no
  incluyen los archivos. Es una decisión de gasto del founder.
- **Abogado:** texto de transparencia, plazo legal de retención, canal del *work product* y qué debe decir una negación.
- Los nombres de las ocho coberturas siguen marcados en el front como pendientes de validar.
- Un `claims_lead` que también es miembro de la firma asegurada vería lo interno de su propio caso. No se bloquea,
  porque hoy Arca son dos personas; queda registrado en el log.
- El personal de Arca entra sin segundo factor, y los archivos no pasan por antivirus.

## 15. Lo que queda a criterio de quien construye

Nombres internos, columnas exactas, reparto en módulos, redacción de correos y pantallas en el tono actual, textos de
error, paginación y límites de frecuencia, siguiendo las convenciones de los dos `CLAUDE.md`.
