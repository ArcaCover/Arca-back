# Estado — 2026-12-31

Se actualiza al terminar cada tarea (CLAUDE.md §9). Lo permanente va en `CLAUDE.md`, no aquí.

## Dónde está el trabajo

- Siniestros (DN-15), rama `feat/claims` en los dos repos. Orden de publicación: DN-15 §11.
- **En pilot desde el 2026-12-31** (front #75, back #62 y #63).
- **Encendido en producción desde el 2026-12-31** (front #76, back #61, `contracts-v0.8.0`): migración aplicada en "Arca-base", bucket
  privado `claim-documents` creado y `CLAIMS_ENABLED=true`. La entrada "Claims" la ven todas las organizaciones; reportar, solo las que tienen
  póliza emitida; hoy es una.
- Roles `claims_handler` y `claims_lead` para Jesús y Juan José (runbook §10, paso 5).
- **Falta la prueba completa en producción** (DN-15 §12): necesita a las dos personas con su sesión. Un caso no se borra, así que la
  prueba se queda con el número 1. También falta la cuenta del underwriter de prueba.
- PostgREST de pilot se quedó sin conexiones a la base dos veces (PGRST003, 12 y 29 de diciembre): sigue encendido, `/health` dice
  "ok" y la API no arranca en el siguiente despliegue. La causa más probable es un fallo conocido (hasql-pool#60): cierra las
  conexiones ociosas a los 30 s y, si en ese momento entra una petición, pierde una conexión para siempre. Ahora `rest-proxy` suelta
  las suyas a los 20 s y cada despliegue reinicia los dos. En una prueba local, 13 de 1.200 peticiones cortadas sin el ajuste y
  ninguna con él; la pérdida de conexiones no se reprodujo. **Mirar otra vez hacia el 2027-01-15:** tardaba entre 10 y 14 días.
- Producción usa el PostgREST de Supabase (17.1), que no lleva el arreglo (sale en la 18.0); hay casos en su plan gratuito
  (supabase#54620). No se ha visto en ARCA: dos fallos sueltos en 18 días. Si pasa, se reinicia el proyecto en Supabase.

## Hecho (siniestros, back)

- Contrato `insurance-claims.ts` (`contracts-v0.8.0`), migración `20261231000000_insurance_claims.sql`, servicios de
  la firma y de Arca, archivos, avisos, correos con reintento y temporizador cada 5 minutos.
- Revisión independiente (agentes) corregida. Lo más grave: el `UPDATE` del contador sin `WHERE`, que Supabase rechaza (`safeupdate`) y
  PGlite no. Un test recorre ahora todas las funciones de la base.
- Un lead puede reabrir una denegación (Jesús, 2026-12-31; N10 en DN-15 §4).
- Ensayado en un Supabase local (Postgres 17, PostgREST y Storage): `npm run test:supabase`, 40 pruebas, con la base vacía. Los
  comandos `ops-role-cli` y `storage-bucket-cli`, dentro de la imagen de producción. El Caddyfile, en la imagen de Caddy de producción.

## Lo que hace falta de una persona

- Las dos alarmas de siniestros (correo abandonado, temporizador que falla) no existen hasta un `cdk deploy` (runbook §9.1).
- Abogado: texto de transparencia, plazo de retención (`CLAIMS_RETENTION_DAYS`, hoy sin definir: no borra nada), redacción de una
  denegación y canal para material de trabajo protegido.
- Supabase está en el plan gratuito, que no trae copias de seguridad: decidir antes de la primera firma real.

## Anterior (Prompt 29)

- Rama `claude/intelligent-knuth-2wps62` (Prompt 29, sin nombrar Avvo en pantalla), sobre `main`. PR ArcaCover/Arca-back#54.

## Hecho (Prompt 29)

- `views.ts`: Avvo pasa a "Lawyer review directory" (fuente de las tarjetas A1, A3, A6) y "the lawyer review directory" /
  "in the lawyer review directory" en el aviso de evidencia. El Florida Bar sigue nombrado.
- PDF (`quick-scan.ts`): tenía sus propios textos con "Avvo" (lista de fuentes y pie); corregidos. Comprobado con un PDF
  renderizado de verdad (`pdftotext`): ninguna mención.
- Tests: `adapt.test.ts` y `report.test.ts` (nuevo caso: ni la vista ni el PDF nombran la marca). Contratos `0.7.1`
  (solo cadenas, ningún tipo). Fallan solo los 33 conocidos de Chromium/`infra/aws`.

## Lo que hace falta de una persona (Prompt 29)

- Tag `contracts-v0.7.1` sobre el commit de `main` tras fusionar (con squash, el SHA cambia). El front sube a 0.7.1.

## Anterior (Prompt 25)

- Rama `claude/festive-goldberg-2qgxv9` (Prompt 25, compra sin plan). PR ArcaCover/Arca-back#53 a `main`.

## Hecho (Prompt 25)

- `attachAnalysis` (`POST /orgs/:id/analyses`): una organización sin acceso pagado puede adjuntar la cotización que va a
  comprar (`isPurchasableQuote` en `assessment/service.ts`, con `BINDING_ENABLED`). Todo lo demás sigue en `402`.
- `bindingEnabled` llega a la webapp (`WebappDeps` → `OrganizationDeps`) desde `compose.ts`.
- Revisado el resto del camino de compra: `POST /claims`, `POST /orgs`, `POST/GET /assessment/:id/policy`, webhook y
  `GET /orgs/:id[/policies]` no exigen acceso pagado. No había otro eslabón.
- Tests: `mock-binding.test.ts` (checkout abandonado + vuelta con scan nuevo; con binding apagado no adjunta nada).
  1933 en verde; fallan los 33 conocidos de Chromium/`infra/aws`.
- Sin cambio de contrato, sin migración, sin tag.

## Anterior (PR ArcaCover/Arca-back#52)
- Rama `claude/compassionate-ptolemy-4y2g91` (sobre `main`, que ya tiene el PR #51 de pólizas). PR ArcaCover/Arca-back#52.

## Hecho

- `PolicyView` en `packages/contracts/src/webapp.ts`: `Policy` de `layer2.ts` extendido con `insured { name, domain }`.
- `GET /orgs/:id/policies`: pólizas `issued` de la organización con sesión, la más reciente primero; `[]` si no hay.
  Repositorio: `issuedPolicies(orgId)` (memoria, Supabase, aislamiento de debug). Sin migración nueva.
- Contratos subidos a `0.7.0` (final).
- Tests: 1931 en verde. Fallan en local los 33 de Chromium/`infra/aws` por el contenedor (también en `main`).

## Decisiones tomadas que no están en CLAUDE.md

- Ninguna: el nombre vivo del asegurado (con su disparador) y la lectura de pólizas sin acceso pagado están en CLAUDE.md §2.

## Lo que hace falta de una persona

1. **Tag `contracts-v0.7.0`, después de fusionar el PR.** El tag final va sobre `main`: el SHA definitivo es el del commit
   resultante en `main` tras la fusión (con squash cambia; no etiquetar el commit de la rama). Comandos:

   ```bash
   git fetch origin main
   git log origin/main -1 --format='%H %s'   # este SHA es el que se etiqueta
   git tag contracts-v0.7.0 <SHA>
   git push origin contracts-v0.7.0
   ```
2. Pendientes anteriores siguen: `db:push` de las migraciones de pólizas en "Arca-base", `bar-discipline-variants.sql`,
   Stripe en pilot, `bind_with_conditions` sin condiciones.
