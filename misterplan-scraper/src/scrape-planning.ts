/**
 * Scraping del Planning de MisterPlan.
 *
 * Estructura (verificada en vivo sobre el planning real, 15/10/2026):
 *   - El planning vive en el DOCUMENTO PRINCIPAL, no en un iframe
 *   - `div.reserva[id_reserva]`, uno por reserva y por día, más clones
 *     `_bloqueo_fantasma_N` en las filas de las demás habitaciones
 *   - Un clic selecciona la reserva y despliega la barra `#abrir_reserva`
 *   - La ficha se pinta en `#modalCentral`, contenedor único y reutilizado
 *
 * Estrategia:
 *   1. Situar el planning en cada ventana de 14 días (goToFecha, absoluta)
 *   2. Listar las reservas ÚNICAS aún no vistas (getReservaRefs)
 *   3. Por cada una: clic → "Abrir Reserva" → esperar `#modalCentral.show`
 *      → comprobar que el id de la ficha es el pedido → parseModal
 *   4. Cerrar la ficha SIN borrarla del DOM, siguiente reserva
 *
 * Robustez:
 *   - Si un click falla, log warning y continuar (no abortar todo el run)
 *   - Si el modal no aparece en 5s, marcar error pero seguir
 *   - Si MisterPlan invalida sesión a mitad de run, intentar re-login una vez
 */

import type { Page, Frame } from 'puppeteer';
import { log } from 'crawlee';
import type { ReservaScraped, ScrapingError } from './types.js';
import { parseModalReserva } from './parse-modal.js';

export interface ScrapeOptions {
  monthsAhead: number;
  monthsBack: number;
  debug?: boolean;
  /** Loguea las líneas con importe del modal cuando no se extrae ningún complementario */
  debugComplementarios?: boolean;
  /** Callback para guardar screenshots de debugging */
  saveScreenshot?: (name: string, buffer: Buffer) => Promise<void>;
  /** Tiempo máximo por ficha y por cambio de ventana (por defecto, 45 s) */
  limitePasoMs?: number;
  /** Callback tras cada mes procesado — persiste incremental antes de posible timeout */
  onMonthComplete?: (monthReservas: ReservaScraped[], monthIndex: number, totalMonths: number) => Promise<void>;
}

export interface ScrapeResult {
  reservas: ReservaScraped[];
  errors: ScrapingError[];
  monthsScraped: number;
  /**
   * Datos para reconciliar al final: qué rango se ha recorrido entero y qué
   * reservas se vieron en pantalla pero no se pudieron leer. Con esto el
   * panel puede marcar como anuladas las filas que MisterPlan ya no muestra
   * sin arriesgarse a tocar las que simplemente fallaron.
   */
  reconciliacion: {
    completa: boolean;
    desde: string;
    hasta: string;
    fallidas: Array<{ fecha_inicio: string; fecha_fin: string }>;
  };
}

/**
 * Obtiene el frame principal donde vive el planning.
 * MisterPlan TCloudV2 usa exactamente 1 iframe principal.
 */
async function getMainFrame(page: Page): Promise<Frame> {
  // Wait for at least one frame other than main to exist
  await page.waitForFunction(() => document.querySelectorAll('iframe').length > 0, { timeout: 15000 })
    .catch(() => null);

  const frames = page.frames();
  // Elegimos el frame cuyo URL contenga TCloudV2
  const cloud = frames.find((f) => /TCloudV2/i.test(f.url())) ?? frames[1] ?? frames[0];
  if (!cloud) throw new Error('No iframe found in MisterPlan home');
  return cloud;
}

/** Navegar al Planning desde el menú principal o desde el dashboard */
async function gotoPlanning(page: Page, frame: Frame): Promise<Frame> {
  log.info('Navigating to Planning section');

  // 1. Buscar por texto exacto "Planning" en cualquier elemento clicable
  //    (la home post-login muestra menú lateral con items + botón "Ir al Planning")
  const clicked = await page.evaluate(() => {
    const candidates = Array.from(document.querySelectorAll('a, button, li, div, span'));
    for (const el of candidates) {
      const txt = (el.textContent || '').trim();
      if (/^(Ir al Planning|Planning)$/i.test(txt)) {
        const target = el.closest('a, button, li, [onclick], [data-href]') || el;
        (target as HTMLElement).click();
        return { found: true, text: txt, tag: el.tagName };
      }
    }
    return { found: false };
  });
  log.info(`Planning click result: ${JSON.stringify(clicked)}`);

  // Esperar navegación o cambio de iframe
  await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 10000 }).catch(() => null);
  await new Promise((r) => setTimeout(r, 2000));

  // También intentar en el frame por si hace falta
  if (!clicked.found) {
    try {
      await frame.evaluate(() => {
        const candidates = Array.from(document.querySelectorAll('a, button, li, div, span'));
        for (const el of candidates) {
          const txt = (el.textContent || '').trim();
          if (/^(Ir al Planning|Planning)$/i.test(txt)) {
            (el as HTMLElement).click();
            return true;
          }
        }
        return false;
      });
    } catch {
      // ignore
    }
  }

  if (!clicked.found) {
    log.warning('Could not find Planning menu link — assuming we are already in Planning view');
  }

  // Re-fetch frame after navigation in case it reloaded
  await page.waitForNetworkIdle({ idleTime: 1000, timeout: 15000 }).catch(() => null);
  return getMainFrame(page);
}

/** Hace click en el botón siguiente mes del header del Planning */
async function clickNextMonth(frame: Frame): Promise<boolean> {
  return await navigateMonth(frame, +1);
}

/**
 * Navega ±N meses en el planning de MisterPlan.
 * MisterPlan expone un input de fecha (dd/mm/yyyy) en la cabecera del planning.
 * Cambiar su valor + trigger change() hace que el planning re-renderice al mes correspondiente.
 * Es más robusto que buscar botones chevron cuyo selector cambia entre versiones.
 */
async function navigateMonth(frame: Frame, direction: number): Promise<boolean> {
  try {
    const result = await frame.evaluate((dir: number) => {
      // Buscar TODOS los inputs con formato dd/mm/yyyy
      const inputs = Array.from(document.querySelectorAll('input')) as HTMLInputElement[];
      const dateInput = inputs.find(i =>
        i.offsetParent !== null &&
        /^\d{2}\/\d{2}\/\d{4}$/.test(i.value)
      );
      if (!dateInput) return { ok: false, reason: 'no visible date input found' };
      const parts = dateInput.value.split('/').map(Number);
      const [d, m, y] = parts;
      if (!d || !m || !y) return { ok: false, reason: 'invalid date value: ' + dateInput.value };
      const date = new Date(y, m - 1, d);
      date.setMonth(date.getMonth() + dir);
      const pad = (n: number) => String(n).padStart(2, '0');
      const newVal = `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
      dateInput.value = newVal;
      dateInput.dispatchEvent(new Event('input', { bubbles: true }));
      dateInput.dispatchEvent(new Event('change', { bubbles: true }));
      // jQuery event si está disponible
      const w: any = window;
      if (w.jQuery) {
        try { w.jQuery(dateInput).trigger('change'); w.jQuery(dateInput).change(); } catch {}
      }
      dateInput.blur();
      return { ok: true, oldVal: `${pad(d)}/${pad(m)}/${y}`, newVal };
    }, direction);
    if ((result as any)?.ok) {
      log.info(`Month navigation via date input: ${(result as any).oldVal} → ${(result as any).newVal}`);
      // Esperar a que el planning re-renderice
      await new Promise(r => setTimeout(r, 1500));
      return true;
    } else {
      log.warning(`Date input nav failed: ${(result as any)?.reason || 'unknown'}`);
    }
  } catch (e: any) {
    log.warning(`navigateMonth exception: ${e.message}`);
  }
  return false;
}

/**
 * Navega a un mes CONCRETO (año + mes) y VERIFICA que el planning lo muestra.
 *
 * Por qué absoluto y no ±1: navigateMonth leía el valor actual del input y le
 * sumaba un mes. Eso arrastra dos fallos que dejaban meses pasados sin releer:
 *  · desbordamiento de día (31 de marzo −1 mes = 3 de marzo), y
 *  · si MrPlan no reescribe el input tras el re-render, el siguiente salto
 *    parte de un valor viejo y se repite o se salta un mes.
 * Además antes se devolvía true por el mero hecho de escribir en el input,
 * sin comprobar que el planning hubiera cambiado de mes.
 */
type Rango = { desde: string; hasta: string };

/**
 * Lo que la rejilla enseñaba en la última ventana bien situada: un rango,
 * `null` si estaba vacía, `undefined` si aún no se ha situado ninguna.
 *
 * Si tras pedir otra fecha la rejilla sale idéntica, puede que el planning no
 * se haya movido: el 08/11 pidió el 03/07/2026, siguió mostrando 18/06–09/07,
 * se dio por buena porque estaba "cerca" y nunca se leyó del 10 al 16 de
 * julio; la reconciliación marcó como anuladas 4 reservas reales.
 *
 * Pero también sale idéntica cuando SÍ se ha movido y las dos ventanas tienen
 * a la vista la misma y única reserva, o ninguna. Pasa en fechas lejanas, y
 * por eso la nocturna no reconciliaba nunca (26/12). Para distinguirlo se va
 * a otra ventana y se vuelve: ver goToFecha().
 */
let rangoAnterior: Rango | null | undefined;

/** Ventanas ya verificadas en esta pasada que tenían algo pintado. */
let ventanasBuenas: Array<{ iso: string; rango: Rango }> = [];

/**
 * Olvida lo visto en una pasada anterior y apunta lo que el planning enseña al
 * abrirse, para que la primera ventana tampoco se dé por buena sin moverse.
 */
export async function reiniciarNavegacion(frame: Frame): Promise<void> {
  ventanasBuenas = [];
  rangoAnterior = (await rangoVisible(frame)) ?? undefined;
}

const mismoRango = (a: Rango | null | undefined, b: Rango | null | undefined): boolean =>
  a === b || (!!a && !!b && a.desde === b.desde && a.hasta === b.hasta);

/**
 * La rejilla enseña desde el día anterior al pedido hasta 22 días después
 * (medido en los registros del 25 y 26/12). Con el tope en 20 días, una
 * ventana cuya única reserva cayera al final se rechazaba estando bien.
 */
const ANCHO_VENTANA_DIAS = 24;

function estaCerca(rango: Rango | null, iso: string): boolean {
  if (!rango) return true;
  const margen = ANCHO_VENTANA_DIAS * 864e5;
  return (
    Math.abs(Date.parse(rango.desde) - Date.parse(iso)) < margen &&
    Date.parse(rango.hasta) >= Date.parse(iso) - margen
  );
}

const enFormatoPlanning = (iso: string): string => iso.split('-').reverse().join('/');

/** Escribe la fecha en el selector del planning, espera y lee lo que hay pintado. */
async function pedirFecha(
  frame: Frame,
  objetivo: string,
  esperaMs: number,
): Promise<{ input: string | null; rango: Rango | null } | null> {
  const res = await frame.evaluate((target: string) => {
    const inputs = Array.from(document.querySelectorAll('input')) as HTMLInputElement[];
    const dateInput = inputs.find(
      (i) => i.offsetParent !== null && /^\d{2}\/\d{2}\/\d{4}$/.test(i.value),
    );
    if (!dateInput) return { ok: false, reason: 'no visible date input' };
    dateInput.value = target;
    dateInput.dispatchEvent(new Event('input', { bubbles: true }));
    dateInput.dispatchEvent(new Event('change', { bubbles: true }));
    const w: any = window;
    if (w.jQuery) {
      try { w.jQuery(dateInput).trigger('change'); w.jQuery(dateInput).change(); } catch {}
    }
    dateInput.blur();
    return { ok: true };
  }, objetivo);

  if (!(res as any)?.ok) {
    log.warning(`goToFecha ${objetivo}: ${(res as any)?.reason}`);
    return null;
  }

  await new Promise((r) => setTimeout(r, esperaMs));

  const input = await frame.evaluate(() => {
    const inputs = Array.from(document.querySelectorAll('input')) as HTMLInputElement[];
    const di = inputs.find(
      (i) => i.offsetParent !== null && /^\d{2}\/\d{2}\/\d{4}$/.test(i.value),
    );
    return di ? di.value : null;
  });
  return { input, rango: await rangoVisible(frame) };
}

/**
 * Lleva el planning a otra ventana ya conocida y comprueba que CAMBIA.
 * Después, si al volver a pedir la fecha buena la rejilla cambia otra vez, es
 * seguro que el planning se ha movido, aunque enseñe lo mismo que antes.
 */
async function irAPivote(
  frame: Frame,
  iso: string,
  actual: Rango | null,
  esperaMs: number,
): Promise<boolean> {
  let pivotes = ventanasBuenas
    .filter((v) => !mismoRango(v.rango, actual))
    .slice(-2)
    .reverse()
    .map((v) => v.iso);
  // Si aún no se conoce ninguna, sirven cuatro semanas antes o después: no
  // comparten días con la que se pide. Pueden salir vacías, y eso también es un
  // cambio siempre que ahora mismo haya algo pintado.
  if (pivotes.length === 0) {
    pivotes = [28, -28].map((dias) => new Date(Date.parse(iso) + dias * 864e5).toISOString().slice(0, 10));
  }
  for (const pivote of pivotes) {
    for (let intento = 1; intento <= 2; intento++) {
      const objetivo = enFormatoPlanning(pivote);
      const visto = await pedirFecha(frame, objetivo, esperaMs * intento);
      if (!visto) return false;
      if (
        visto.input === objetivo &&
        !mismoRango(visto.rango, actual) &&
        estaCerca(visto.rango, pivote)
      ) {
        rangoAnterior = visto.rango;
        return true;
      }
    }
  }
  return false;
}

/**
 * Sitúa el planning en una fecha y VERIFICA que se ha movido.
 *
 * Condiciones: el selector dice la fecha pedida, lo pintado está en torno a
 * ella y la rejilla ha cambiado respecto a lo último que se vio.
 *
 * No basta con exigir que la ventana CONTENGA la fecha: el rango se deduce de
 * las reservas pintadas, y si ese día no hay ninguna el planning está bien
 * situado pero la comprobación falla.
 */
export async function goToFecha(frame: Frame, iso: string, esperaMs = 1500): Promise<boolean> {
  const objetivo = enFormatoPlanning(iso);

  // Segunda ronda solo si en la primera la rejilla no ha cambiado y se ha
  // podido demostrar, yendo a otra ventana, que el planning responde.
  for (let ronda = 1; ronda <= 2; ronda++) {
    let sinCambio = false;
    let rango: Rango | null = null;

    for (let intento = 1; intento <= 3; intento++) {
      const visto = await pedirFecha(frame, objetivo, esperaMs * intento);
      if (!visto) return false;
      rango = visto.rango;
      const bienSituado = visto.input === objetivo && estaCerca(rango, iso);
      sinCambio = bienSituado && mismoRango(rango, rangoAnterior);

      if (bienSituado && !sinCambio) {
        rangoAnterior = rango;
        if (rango) ventanasBuenas.push({ iso, rango });
        log.info(
          `Planning en ${objetivo}${rango ? ` · ventana ${rango.desde}..${rango.hasta}` : ' · sin reservas'} ` +
            `(intento ${intento}${ronda > 1 ? ', comprobado yendo a otra fecha y volviendo' : ''})`,
        );
        return true;
      }
      const detalle = `input=${visto.input ?? '?'} rejilla=${rango ? rango.desde + '..' + rango.hasta : 'vacía'}`;
      if (sinCambio) {
        log.info(`goToFecha ${objetivo}: ${detalle} — igual que la ventana anterior (intento ${intento})`);
        // Un reintento por si solo iba lento; insistir más no aclara nada.
        if (intento === 2) break;
      } else {
        log.warning(`goToFecha ${objetivo}: ${detalle} (intento ${intento})`);
      }
    }

    if (!sinCambio || ronda === 2) break;
    if (!(await irAPivote(frame, iso, rango, esperaMs))) {
      log.warning(`goToFecha ${objetivo}: el planning tampoco cambia al pedir otra fecha`);
      break;
    }
  }
  log.warning(`goToFecha ${objetivo}: no se ha podido demostrar que el planning se haya movido`);
  return false;
}

/**
 * Primer y último día que el planning tiene pintados ahora mismo.
 *
 * Importa porque la rejilla NO muestra un mes entero: enseña una ventana de
 * ancho variable (unos 20 días con la ventana del navegador del robot). Al
 * recorrer el histórico mes a mes situándonos en el día 01, los días finales
 * de cada mes no se leían nunca: la reserva de Ignacio Sanchis del 29 al 31
 * de julio de 2026 no entró en ninguna pasada, y seguía en la base con el
 * dato obsoleto de julio. Por eso ahora se recorre por quincenas.
 */
async function rangoVisible(frame: Frame): Promise<Rango | null> {
  const r = await frame
    .evaluate(() => {
      const fechas = Array.from(document.querySelectorAll('div.reserva'))
        .map((e) => e.getAttribute('fecha_inicio') || e.getAttribute('fecha') || '')
        .filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f))
        .sort();
      if (!fechas.length) return null;
      return { desde: fechas[0], hasta: fechas[fechas.length - 1] };
    })
    .catch(() => null);
  return r;
}

async function clickPrevMonth(frame: Frame): Promise<boolean> {
  // Estrategia 1: cambiar el input de fecha (más fiable en MisterPlan TCloudV2)
  const navOk = await navigateMonth(frame, -1);
  if (navOk) return true;
  // Estrategia 2 (fallback): buscar botones chevron por selector CSS
  const candidates = [
    'button[title*="anterior" i], button[aria-label*="anterior" i]',
    'button[title*="previous" i], button[aria-label*="previous" i]',
    'button[title*="prev" i], button[aria-label*="prev" i]',
    '.fc-prev-button',
    '.btn-prev-month, .btn-prev',
    'a.prev, a[data-action="prev"], a[data-direction="prev"]',
    '[data-action="prev-month"], [data-action="prevMonth"]',
    'button.flecha-izq, .arrow-left, .icon-arrow-left',
    'i.fa-chevron-left, i.fa-arrow-left, i.fa-angle-left',
    'span.flecha-anterior',
    '#prev, #prev-month, #btnAnterior, #btn-anterior',
  ];
  for (const sel of candidates) {
    try {
      const el = await frame.$(sel);
      if (el) {
        await el.click({ delay: 50 });
        return true;
      }
    } catch { /* try next */ }
  }
  // Fallback: buscar por texto del botón (← < anterior previa ant)
  try {
    const result = await frame.evaluate(() => {
      const cands = Array.from(document.querySelectorAll('button, a, span, div')) as HTMLElement[];
      const candidate = cands.find((el) => {
        const t = (el.textContent || '').trim().toLowerCase();
        const cl = (el.className || '').toString().toLowerCase();
        const id = (el.id || '').toLowerCase();
        // Símbolos clave del botón anterior
        if (t === '<' || t === '‹' || t === '←' || t === '«' || t === '<<') return true;
        if (/^(anterior|previa|prev|atrás|atras)\b/i.test(t)) return true;
        if (/prev|anterior|atras|left|izq/.test(cl + ' ' + id) && (el as HTMLElement).offsetParent !== null) return true;
        return false;
      });
      if (candidate) {
        // Si es un icono dentro de un botón, clickear el padre
        const target = candidate.tagName === 'I' || candidate.tagName === 'SPAN' ? candidate.closest('button, a') as HTMLElement || candidate : candidate;
        target.click();
        return { ok: true, tag: target.tagName, text: target.textContent?.slice(0, 30), cls: target.className?.slice(0, 60) };
      }
      return { ok: false };
    });
    if (result.ok) {
      log.info(`Prev month clicked via text/class search: ${JSON.stringify(result)}`);
      return true;
    }
  } catch (e: any) {
    log.warning(`Prev month text search failed: ${e.message}`);
  }
  // Último fallback: dump del HTML para diagnóstico
  try {
    const html = await frame.evaluate(() => document.documentElement.outerHTML.slice(0, 50000));
    const KeyValueStore = (await import('crawlee')).KeyValueStore;
    const store = await KeyValueStore.open('debug-screenshots');
    await store.setValue(`planning-html-${Date.now()}.html`, html, { contentType: 'text/html' });
    log.info('Planning HTML dumped to debug-screenshots for selector inspection');
  } catch {}
  return false;
}

/**
 * Referencia a UNA reserva del planning.
 *
 * MisterPlan pinta un `div.reserva` por reserva Y POR DÍA, y además genera
 * clones con el sufijo `_bloqueo_fantasma_N` en las filas de las demás
 * habitaciones. En una vista de octubre 2026 eso son 96 elementos para solo
 * 14 reservas reales: abríamos la misma ficha siete veces.
 */
type ReservaRef = { domId: string; idReserva: string; fechaInicio: string; fechaFin: string };

/**
 * Una entrada por reserva real: sin clones fantasma, sin repetir días.
 * La ficha trae todas las habitaciones de la reserva, así que abrirla una vez
 * basta (parse-modal ya emite una fila por habitación).
 */
async function getReservaRefs(frame: Frame): Promise<ReservaRef[]> {
  const refs: ReservaRef[] = await frame
    .evaluate(() => {
      const out: Array<{ domId: string; idReserva: string; fechaInicio: string; fechaFin: string }> = [];
      const vistos = new Set<string>();
      const els = Array.from(document.querySelectorAll('div.reserva')) as HTMLElement[];
      for (const el of els) {
        if (/bloqueo_fantasma/i.test(el.id)) continue;          // clon de MisterPlan
        // Los cierres y bloqueos de disponibilidad también son `.reserva`,
        // pero NO tienen ficha: al seleccionarlos la barra inferior ofrece
        // "Borrar Bloqueos", no "Abrir Reserva". Las reservas reales llevan
        // `.final`; los bloqueos, `.bloqueo`.
        if (!el.classList.contains('final') || el.classList.contains('bloqueo')) continue;
        if (el.closest('.modal, .modal-dialog, [role="dialog"]')) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const idReserva = el.getAttribute('id_reserva') || '';
        const clave = idReserva || el.id;
        if (!clave || vistos.has(clave)) continue;              // mismo id en varios días
        vistos.add(clave);
        if (el.id) out.push({
          domId: el.id,
          idReserva,
          fechaInicio: el.getAttribute('fecha_inicio') || el.getAttribute('fecha') || '',
          fechaFin: el.getAttribute('fecha_fin') || el.getAttribute('fecha') || '',
        });
      }
      return out;
    })
    .catch(() => [] as ReservaRef[]);
  log.info(`Reservas únicas en el planning: ${refs.length}`);
  return refs;
}

/**
 * Botón "Abrir Reserva" de la barra inferior.
 *
 * Verificado en vivo el 15/10/2026 sobre el planning real: un ÚNICO clic sobre
 * la reserva la selecciona y despliega `#abrir_reserva`. El doble clic que
 * hacíamos antes seleccionaba y volvía a deseleccionar, así que la barra nunca
 * llegaba a quedar en pantalla y el log repetía
 * `No se encontró un botón "Abrir Reserva" visible`.
 */
const ABRIR_SELECTOR =
  '#abrir_reserva li.abrirReservaEvnt, #abrir_reserva a.linkBarraHerramientas';

/**
 * La ficha se abre SIEMPRE en `#modalCentral`, en el documento principal.
 *
 * Dos trampas comprobadas en el DOM real:
 *
 *  1. `#modalCentral` es `position: fixed`, y para un elemento fijo
 *     `offsetParent` vale `null` SIEMPRE, abierto o cerrado. Todas nuestras
 *     comprobaciones de visibilidad usaban `offsetParent !== null`, así que el
 *     modal se daba por no abierto incluso estándolo. Aquí se mira la clase
 *     `show`, el `display` calculado y el alto real del contenido.
 *  2. `#modalCentral` es un contenedor ÚNICO que MisterPlan reutiliza para
 *     cada ficha. No se puede borrar del DOM (ver closeModal).
 */
async function modalAbierto(frame: Frame, timeoutMs: number): Promise<boolean> {
  const ok = await frame
    .waitForFunction(
      () => {
        const m = document.getElementById('modalCentral');
        if (!m) return false;
        if (!m.classList.contains('show')) return false;
        if (getComputedStyle(m).display === 'none') return false;
        const c = m.querySelector('.modal-content') as HTMLElement | null;
        return !!c && c.getBoundingClientRect().height > 100;
      },
      { timeout: timeoutMs },
    )
    .catch(() => null);
  return !!ok;
}

/**
 * Clic en la reserva → clic en "Abrir Reserva" → esperar `#modalCentral`.
 * Devuelve el frame donde está la ficha, o null si no abrió.
 */
async function openReservaModal(
  frame: Frame,
  ref: ReservaRef,
  debug = false,
): Promise<Frame | null> {
  try {
    const handle = await frame.$(`div.reserva[id="${ref.domId}"]`);
    if (!handle) {
      if (debug) log.warning(`Reserva ${ref.idReserva}: el elemento ${ref.domId} ya no está en el DOM`);
      return null;
    }

    try {
      await handle.evaluate((el: any) => el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }));
      await new Promise((r) => setTimeout(r, 150));
    } catch { /* ignore */ }

    // 1) UN solo clic: selecciona la reserva y despliega la barra inferior.
    //    Hay que CONFIRMAR que la selección ha cambiado. La barra
    //    `#abrir_reserva` no se vacía entre fichas: conserva el tamaño de la
    //    selección anterior, así que `waitForSelector(visible)` daba positivo
    //    aunque el clic no hubiera entrado, y acto seguido pulsábamos un botón
    //    que ya no apuntaba a nada. La reserva seleccionada lleva la clase
    //    `seleccionada_principal`.
    let seleccionada = false;
    for (let intento = 0; intento < 3 && !seleccionada; intento++) {
      try {
        if (intento === 0) {
          await handle.click({ delay: 40 });
        } else {
          // Reintento: clic sintético. El planning engancha la selección con
          // un handler delegado de jQuery, que sí responde a `el.click()`,
          // y así no dependemos de que el ratón acierte en una barra de
          // pocos píxeles o medio salida del scroll horizontal.
          await handle.evaluate((el: any) => el.click());
        }
      } catch { /* reintento */ }
      seleccionada = !!(await frame
        .waitForFunction(
          (id: string) => {
            const sel = document.querySelector('.reserva.seleccionada_principal');
            return !!sel && sel.getAttribute('id_reserva') === id;
          },
          { timeout: 2000 },
          ref.idReserva,
        )
        .catch(() => null));
    }
    if (!seleccionada) {
      if (debug) log.warning(`Reserva ${ref.idReserva}: el clic no llegó a seleccionarla`);
      return null;
    }

    // 2) Botón "Abrir Reserva".
    const btn = await frame
      .waitForSelector(ABRIR_SELECTOR, { visible: true, timeout: 4000 })
      .catch(() => null);
    if (!btn) {
      if (debug) log.warning(`Reserva ${ref.idReserva}: la barra "Abrir Reserva" no apareció tras seleccionarla`);
      return null;
    }
    // Clic con ratón y, si Puppeteer lo rechaza ("Node is either not
    // clickable or not an Element": el botón se repinta justo al seleccionar),
    // clic sintético. El handler es delegado de jQuery y acepta los dos;
    // comprobado en el planning real.
    try {
      await btn.click({ delay: 60 });
    } catch {
      const ok = await frame
        .evaluate((sel: string) => {
          const el = document.querySelector(sel) as HTMLElement | null;
          if (!el) return false;
          el.click();
          return true;
        }, '#abrir_reserva li.abrirReservaEvnt')
        .catch(() => false);
      if (!ok) {
        if (debug) log.warning(`Reserva ${ref.idReserva}: no se pudo pulsar "Abrir Reserva"`);
        return null;
      }
    }

    // 3) Esperar la ficha.
    if (!(await modalAbierto(frame, 8000))) {
      if (debug) log.warning(`Reserva ${ref.idReserva}: #modalCentral no llegó a abrirse`);
      return null;
    }

    // 4) Comprobar que la ficha abierta es la que pedimos. Si la barra
    //    conservaba la selección anterior parsearíamos la reserva equivocada
    //    sin enterarnos — exactamente el tipo de fallo silencioso que nos ha
    //    costado los descuadres de este proyecto.
    const idEnModal = await frame
      .evaluate(() => {
        const b = document.querySelector('#modalCentral [id_reserva]');
        return b ? b.getAttribute('id_reserva') : null;
      })
      .catch(() => null);
    if (idEnModal && ref.idReserva && idEnModal !== ref.idReserva) {
      log.warning(`FICHA_CRUZADA: pedida ${ref.idReserva}, abierta ${idEnModal} — se descarta`);
      return null;
    }

    if (debug) log.info(`Ficha abierta · reserva ${ref.idReserva}`);
    return frame;
  } catch (err) {
    log.warning(`openReservaModal ${ref.idReserva} falló: ${(err as Error).message}`);
    return null;
  }
}

/**
 * Cierra la ficha.
 *
 * NADA DE CIRUGÍA SOBRE EL DOM. Dos versiones seguidas han muerto aquí:
 *   · la primera borraba los nodos `.modal`, y con ellos `#modalCentral`, que
 *     es el contenedor único que MisterPlan reutiliza para todas las fichas;
 *   · la segunda ya no borraba nada, pero forzaba `display:none`, quitaba la
 *     clase `show` y eliminaba el backdrop a mano. Eso desincroniza el estado
 *     interno de Bootstrap: cree que el modal sigue abierto y la siguiente
 *     llamada a `show` no hace nada. Síntoma: abre la PRIMERA ficha de cada
 *     mes y ninguna más.
 *
 * Comprobado en vivo sobre el planning real (15/10/2026): pulsando el botón
 * de cierre, Bootstrap deja solo el `#modalCentral` oculto, cero backdrops y
 * el body limpio, y la ficha siguiente abre sin problema.
 */
async function closeModal(frame: Frame): Promise<void> {
  // El aspa de cierre es un botón pequeño del header, arrastrable y a veces
  // tapado. El clic con ratón fallaba en todas las fichas y nos costaba ocho
  // segundos de espera cada una. Bootstrap resuelve el cierre con un handler
  // delegado, así que un `el.click()` sirve igual.
  await frame
    .evaluate(() => {
      const b = document.querySelector(
        '#modalCentral button[data-dismiss="modal"], #modalCentral button[data-bs-dismiss="modal"]',
      ) as HTMLElement | null;
      if (b) b.click();
    })
    .catch(() => null);

  const cerrado = await frame
    .waitForFunction(
      () => {
        const m = document.getElementById('modalCentral');
        if (!m) return true;
        return !m.classList.contains('show') && getComputedStyle(m).display === 'none';
      },
      { timeout: 3000 },
    )
    .catch(() => null);
  if (cerrado) return;

  // Fallback: pedírselo a Bootstrap, que se encarga de backdrop y body.
  await frame
    .evaluate(() => {
      const w = window as any;
      try {
        if (w.jQuery) w.jQuery('#modalCentral').modal('hide');
      } catch { /* ignore */ }
    })
    .catch(() => null);
  await frame
    .waitForFunction(
      () => {
        const m = document.getElementById('modalCentral');
        return !m || getComputedStyle(m).display === 'none';
      },
      { timeout: 3000 },
    )
    .catch(() => null);
  log.warning('closeModal: la ficha no se cerró por el botón; forzado por jQuery');
}

/** El navegador no ha contestado a tiempo: la página está atascada. */
class PaginaAtascada extends Error {}

/**
 * Corta una espera que no termina. El presupuesto de tiempo solo se mira entre
 * ficha y ficha: el 16/12 una se quedó colgada 18 minutos, se comió el margen
 * del cierre limpio y el run murió como TIMED-OUT sin decir en qué reserva.
 *
 * No cancela lo que hubiera en marcha, así que después de un corte NO se debe
 * seguir usando la página: una pulsación pendiente podría entrar en otra ficha.
 */
async function conLimite<T>(trabajo: Promise<T>, ms: number, que: string): Promise<T> {
  let reloj: NodeJS.Timeout | undefined;
  const limite = new Promise<never>((_, rechazar) => {
    reloj = setTimeout(
      () => rechazar(new PaginaAtascada(`${que}: sin respuesta en ${Math.round(ms / 1000)} s`)),
      ms,
    );
  });
  trabajo.catch(() => null); // si falla después del corte, que no tumbe el proceso
  try {
    return await Promise.race([trabajo, limite]);
  } finally {
    clearTimeout(reloj);
  }
}

export async function scrapePlanning(
  page: Page,
  options: ScrapeOptions
): Promise<ScrapeResult> {
  const errors: ScrapingError[] = [];
  const reservas: ReservaScraped[] = [];
  let monthsScraped = 0;

  // Llegar al planning
  const initialFrame = await getMainFrame(page);
  let frame = await gotoPlanning(page, initialFrame);

  // Lista ABSOLUTA de meses a recorrer, calculada desde hoy una sola vez.
  // Antes se retrocedía con N clicks relativos y luego se avanzaba: si un solo
  // salto fallaba en silencio, el resto del recorrido quedaba desplazado y los
  // meses pasados no se releían nunca.
  // PASOS DE 14 DÍAS, no de un mes.
  //
  // La rejilla del planning no muestra un mes entero sino una ventana de unos
  // 20 días. Situándonos en el día 01 de cada mes, los días 21 al 31 no se
  // leían nunca. Con saltos de 14 días cualquier ventana razonable solapa con
  // la siguiente y no queda ningún hueco. El coste extra es solo de
  // navegación: las reservas ya vistas no se vuelven a abrir.
  const hoy = new Date();
  const desde = new Date(hoy.getFullYear(), hoy.getMonth() - options.monthsBack, 1);
  const hasta = new Date(hoy.getFullYear(), hoy.getMonth() + options.monthsAhead, 1);
  const iso = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const objetivos: string[] = [];
  for (let d = new Date(desde); d < hasta; d.setDate(d.getDate() + 14)) {
    objetivos.push(iso(d));
  }
  const totalMonths = objetivos.length;
  log.info(`Ventanas objetivo (${totalMonths}): ${objetivos[0]} … ${objetivos[totalMonths - 1]}`);

  // Una reserva solo se abre UNA vez por ejecución, aunque aparezca en varias
  // ventanas solapadas. Las que fallan se reintentan en la ventana siguiente
  // (solapan ~10 días), hasta dos intentos.
  const exitosas = new Set<string>();
  const intentos = new Map<string, number>();
  const fallidas = new Map<string, { fecha_inicio: string; fecha_fin: string }>();
  let ventanasSaltadas = 0;
  await reiniciarNavegacion(frame);

  // PRESUPUESTO DE TIEMPO — el sync horario tenía timeout de 300s y TODAS las
  // ejecuciones morían como TIMED-OUT. Ahora paramos limpiamente antes del
  // límite: lo ya escrapeado queda persistido y el run acaba en SUCCEEDED.
  const timeoutAtRaw = process.env.ACTOR_TIMEOUT_AT;
  const timeoutAt = timeoutAtRaw ? new Date(timeoutAtRaw).getTime() : null;
  // 75s: con 45s todavía se colaba algún TIMED-OUT cuando el último modal tardaba
  const RESERVA_MARGEN_MS = 75_000;
  /** Fichas seguidas sin abrir antes de dar el planning por roto. */
  const MAX_FALLOS_MODAL = 5;
  /** Ventanas consecutivas en las que no se pudo abrir ninguna ficha. */
  let ventanasSeguidasRotas = 0;
  let modalRoto = false;
  let cortadoPorTiempo = false;
  /** El navegador dejó de contestar: se guarda lo leído y no se sigue. */
  let atascada = false;
  // Por debajo de RESERVA_MARGEN_MS, para que siempre dé tiempo a cerrar bien.
  const LIMITE_PASO_MS = options.limitePasoMs ?? 45_000;
  const tiempoAgotado = () =>
    timeoutAt !== null && Date.now() > timeoutAt - RESERVA_MARGEN_MS;

  for (let m = 0; m < totalMonths; m++) {
    if (tiempoAgotado()) {
      cortadoPorTiempo = true;
      log.warning(`Presupuesto de tiempo agotado antes de la ventana ${m + 1}/${totalMonths} — cierre limpio con ${monthsScraped} ventanas persistidas`);
      break;
    }
    let fallosModalSeguidos = 0;
    const etiquetaMes = objetivos[m];
    log.info(`-- Ventana ${m + 1}/${totalMonths} (desde ${etiquetaMes}) --`);
    const reservasBeforeMonth = reservas.length;

    let enMes = false;
    try {
      frame = await conLimite(getMainFrame(page), LIMITE_PASO_MS, `Planning en ${etiquetaMes}`);
      enMes = await conLimite(goToFecha(frame, etiquetaMes), LIMITE_PASO_MS, `Planning en ${etiquetaMes}`);
    } catch (err) {
      if (!(err instanceof PaginaAtascada)) throw err;
      atascada = true;
      log.error(`PAGINA_ATASCADA: ${err.message}. Se guarda lo leído y se termina la pasada.`);
      errors.push({ step: 'goToFecha', error: err.message, reservaIndex: m });
      break;
    }
    if (!enMes) {
      errors.push({ step: 'goToFecha', error: `no se pudo situar el planning en ${etiquetaMes}`, reservaIndex: m });
      log.warning(`Saltando ${etiquetaMes}: navegación no verificada`);
      ventanasSaltadas++;
      continue;
    }
    await new Promise((r) => setTimeout(r, 1000));
    frame = await getMainFrame(page);

    if (options.debug && options.saveScreenshot) {
      const buf = await page.screenshot({ fullPage: false });
      await options.saveScreenshot(`month-${m}-overview.png`, buf as Buffer);
    }

    let todas = await getReservaRefs(frame);
    if (todas.length === 0) {
      // La primera ventana tras el login a veces se lee antes de que el
      // planning termine de pintar. Una segunda lectura lo resuelve.
      await new Promise((r) => setTimeout(r, 3000));
      todas = await getReservaRefs(frame);
    }
    const refs = todas.filter((r) => !exitosas.has(r.idReserva) && (intentos.get(r.idReserva) ?? 0) < 2);
    log.info(`Ventana ${m + 1}: ${todas.length} reservas en pantalla, ${refs.length} por leer`);

    for (let i = 0; i < refs.length; i++) {
      if (tiempoAgotado()) {
        cortadoPorTiempo = true;
        log.warning(`Presupuesto de tiempo agotado en la ventana ${m + 1} tras ${i}/${refs.length} reservas`);
        break;
      }
      let modalFrame: Frame | null = null;
      const ref = refs[i];
      intentos.set(ref.idReserva, (intentos.get(ref.idReserva) ?? 0) + 1);
      const marcarFallida = (motivo: string) => {
        fallidas.set(ref.idReserva, { fecha_inicio: ref.fechaInicio, fecha_fin: ref.fechaFin });
        log.warning(
          `Ficha sin leer · reserva ${ref.idReserva} (${ref.fechaInicio}..${ref.fechaFin}), ` +
            `intento ${intentos.get(ref.idReserva)}: ${motivo}`,
        );
      };
      try {
        const limiteFicha = Date.now() + LIMITE_PASO_MS;
        modalFrame = await conLimite(
          openReservaModal(frame, ref, options.debug),
          LIMITE_PASO_MS,
          `Abrir la reserva ${ref.idReserva}`,
        );
        if (!modalFrame) {
          marcarFallida('la ficha no se abrió');
          errors.push({ step: 'openModal', error: 'modal not visible', reservaIndex: i });
          fallosModalSeguidos++;
          // Si ninguna ficha abre, MisterPlan ha cambiado el planning. Seguir
          // intentando las 60 restantes solo quema tiempo y créditos: en una
          // ejecución real esto costó 44 minutos por mes sin extraer nada.
          if (fallosModalSeguidos >= MAX_FALLOS_MODAL) {
            // Se abandona ESTA ventana, no el run. Las reservas que no se
            // hayan abierto aquí volverán a aparecer en la ventana siguiente,
            // que solapa 10 días. Solo se da el planning por roto si fallan
            // varias ventanas seguidas enteras.
            ventanasSeguidasRotas++;
            log.warning(
              `MODAL_NO_ABRE: ${fallosModalSeguidos} fichas seguidas sin abrir desde ${etiquetaMes}. ` +
              `Se abandona esta ventana (${ventanasSeguidasRotas} seguidas).`,
            );
            errors.push({ step: 'openModal', error: `MODAL_NO_ABRE tras ${fallosModalSeguidos} intentos`, reservaIndex: i });
            if (ventanasSeguidasRotas >= 3) {
              modalRoto = true;
              log.error('MODAL_NO_ABRE: tres ventanas seguidas sin abrir ninguna ficha. Se aborta.');
            }
            break;
          }
          continue;
        }

        fallosModalSeguidos = 0;
        ventanasSeguidasRotas = 0;
        const parsed = await conLimite(
          parseModalReserva(modalFrame, {
            debugComplementarios: options.debugComplementarios === true,
          }),
          Math.max(1000, limiteFicha - Date.now()),
          `Leer la reserva ${ref.idReserva}`,
        );
        if (parsed && parsed.length > 0) {
          reservas.push(...parsed);
          exitosas.add(ref.idReserva);
          fallidas.delete(ref.idReserva);
        } else {
          marcarFallida('la ficha se abrió pero no se pudo interpretar');
          errors.push({ step: 'parseModal', error: 'parse returned null', reservaIndex: i });
        }
      } catch (err) {
        marcarFallida((err as Error).message);
        if (err instanceof PaginaAtascada) atascada = true;
        errors.push({
          step: 'iterateReserva',
          error: (err as Error).message,
          reservaIndex: i,
        });
      } finally {
        if (!atascada) {
          try {
            await conLimite(closeModal(modalFrame ?? frame), 20_000, `Cerrar la reserva ${ref.idReserva}`);
            await new Promise((r) => setTimeout(r, 300));
          } catch (err) {
            atascada = true;
            log.warning((err as Error).message);
          }
        }
      }
      if (atascada) {
        log.error('PAGINA_ATASCADA: se guarda lo leído y se termina la pasada.');
        break;
      }
    }

    monthsScraped++;

    // Callback incremental: entregar las reservas de ESTE mes al main
    // para que las persista via webhook antes de un posible timeout.
    if (options.onMonthComplete) {
      const monthReservas = reservas.slice(reservasBeforeMonth);
      try {
        await options.onMonthComplete(monthReservas, m, totalMonths);
      } catch (e: any) {
        log.warning(`onMonthComplete callback threw: ${e.message}`);
      }
    }

    if (modalRoto) {
      log.error('Abortando el resto de ventanas: el planning no abre fichas.');
      break;
    }
    if (cortadoPorTiempo || atascada) break;
    // Ya no se avanza de forma relativa: la próxima iteración se sitúa sola
    // en su ventana objetivo con goToFecha().
  }

  // Deduplicar por id_reserva + habitación (multi-room: una fila por habitación; cruces de mes)
  const dedup = new Map<string, ReservaScraped>();
  for (const r of reservas) {
    dedup.set(`${r.id_reserva}|${r.habitacion}`, r);
  }

  const completa = !cortadoPorTiempo && !atascada && !modalRoto && ventanasSaltadas === 0;
  if (fallidas.size > 0) {
    log.warning(`Reservas vistas en el planning que no se pudieron leer: ${fallidas.size}`);
  }
  return {
    reservas: Array.from(dedup.values()),
    errors,
    monthsScraped,
    reconciliacion: {
      completa,
      desde: iso(desde),
      hasta: iso(hasta),
      fallidas: Array.from(fallidas.values()),
    },
  };
}










