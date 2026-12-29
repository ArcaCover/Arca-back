# Estado — 2026-12-29

Se actualiza al terminar cada tarea (CLAUDE.md §9). Lo permanente va en `CLAUDE.md`, no aquí.

## Dónde está el trabajo

- Rama `feat/quick-scan-pdf-redesign` (Prompt 30, rediseño del PDF del Quick Scan; antes `claude/epic-goldberg-0uf6dm`),
  rebasada sobre `main` el 2026-12-29. PR ArcaCover/Arca-back#60, sin fusionar.

## Hecho (Prompt 30)

- `layout.ts` (común a los dos reportes): paleta completa con verde y rojo funcionales, `@page` 13/16 mm, logo oficial
  incrustado como `<svg>` (sin `<metadata>`), Space Grotesk 500/600/700 y Mulish 400/700 como `@font-face` en data URL,
  leídas una vez al cargar el módulo. Fuentes: dependencias `@fontsource/space-grotesk` y `@fontsource/mulish` (OFL,
  subconjunto latino, los mismos archivos que sirve el front, que solo tiene woff de 3 pesos). `renderPdf` sin cambios.
- `quick-scan.ts`: maquetación del diseño (banda en `thead`, anillo, ledger, reputación aparte, fuentes, pie). Textos de
  `view`: `category.label`, señales agrupadas por la regla de cada categoría y píldora de fuente como en `/score`, número
  y puntos redondeados como la pantalla, Reputación filtrada por `scored`. El aviso de evidencia conserva el texto actual.
  "Sources" lista solo website y Florida Bar (el directorio ya no aparece). El ✓ es SVG (no está en el subconjunto latino).
- Capa 2 (`assessment.ts`): hereda logo y fuentes; su maquetación no cambió. Revisado en PDF real.
- Verificado con PDFs reales (`pdffonts`: solo las dos fuentes de marca; cero peticiones). Tests nuevos en
  `report.test.ts` y `report-fonts.test.ts`. En Windows (2026-12-29) fallan solo `infra/aws` y el validador Python.
- Con el `robust` de mock el PDF pasa a una segunda página casi vacía (cierre y línea legal). Pendiente de decisión.

## Lo que hace falta de una persona (Prompt 30)

- Nada de tags ni migraciones. Cambio de contrato aparte (nombre "AI & Data Governance" y párrafo de encuadre), pendiente.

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
