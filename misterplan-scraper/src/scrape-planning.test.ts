/**
 * Pruebas del recorrido del planning contra un MisterPlan simulado, en un
 * Chrome de verdad. No tocan MisterPlan, el panel ni Apify.
 *
 *   npm run test:planning
 *
 * Usa CHROME_PATH o el Google Chrome del Mac. Los datos son inventados.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import puppeteer, { type Browser, type Page } from 'puppeteer';

import { goToFecha, reiniciarNavegacion, scrapePlanning } from './scrape-planning.js';

type Reserva = { id: string; desde: string; hasta: string; colgar?: boolean };
type Simulacion = {
  reservas: Reserva[];
  inicio: string;
  /** Lo que tarda la rejilla en repintar */
  latenciaMs?: number;
  /** Fechas que el planning ignora, y cuántas veces (sin número: siempre) */
  ignora?: Record<string, number | null>;
  /** No repinta nunca, pida lo que se pida */
  muerto?: boolean;
};

/** Imita lo comprobado en el planning real: ventana de 24 días desde el día anterior. */
const PAGINA = `<!doctype html><meta charset="utf-8"><a href="#">Planning</a><iframe srcdoc=""></iframe>
<input id="fecha_picker_planning" value="01/01/2000"><div id="rejilla"></div>
<div id="abrir_reserva" style="display:none"><ul><li class="abrirReservaEvnt">Abrir Reserva</li></ul></div>
<div id="modalCentral" class="modal" style="display:none;position:fixed;top:0;left:0;background:#fff">
  <div class="modal-content" style="height:300px"><button data-dismiss="modal">x</button><pre id="ficha"></pre></div></div>
<style>.reserva{width:60px;height:20px}</style>
<script>
const S = JSON.parse(decodeURIComponent(location.hash.slice(1)));
const dia = 864e5, iso = (t) => new Date(t).toISOString().slice(0, 10), es = (f) => f.split('-').reverse().join('/');
const $ = (s) => document.querySelector(s), picker = $('#fecha_picker_planning');
let elegida = null;
function pintar(f) {
  window.centro = f;
  $('#rejilla').innerHTML = '';
  const a = Date.parse(f) - dia, b = Date.parse(f) + 22 * dia;
  for (const r of S.reservas) for (let t = Date.parse(r.desde); t <= Date.parse(r.hasta); t += dia) {
    if (t < a || t > b) continue;
    const e = document.createElement('div');
    e.className = 'reserva final'; e.id = 'r' + r.id + '_' + iso(t);
    e.setAttribute('id_reserva', r.id); e.setAttribute('fecha', iso(t));
    e.setAttribute('fecha_inicio', r.desde); e.setAttribute('fecha_fin', r.hasta);
    e.onclick = () => { document.querySelectorAll('.seleccionada_principal').forEach((x) => x.classList.remove('seleccionada_principal'));
      e.classList.add('seleccionada_principal'); elegida = r; $('#abrir_reserva').style.display = 'block'; };
    $('#rejilla').append(e);
  }
}
picker.addEventListener('change', () => {
  const f = picker.value.split('/').reverse().join('-');
  if (S.muerto) return;
  if (S.ignora && f in S.ignora) { if (S.ignora[f] === null) return; if (S.ignora[f]-- > 0) return; }
  setTimeout(() => pintar(f), S.latenciaMs || 0);
});
$('.abrirReservaEvnt').onclick = () => {
  if (elegida.colgar) for (;;) {}
  const sal = iso(Date.parse(elegida.hasta) + dia), n = Math.round((Date.parse(sal) - Date.parse(elegida.desde)) / dia);
  $('#modalCentral').setAttribute('data-x', ''); $('#ficha').setAttribute('id_reserva', elegida.id);
  $('#ficha').textContent = 'Reserva desde Booking.com\\nId reserva 9999-' + elegida.id + '\\nEntrada - Salida ' + es(elegida.desde) + ' - ' + es(sal) +
    ' (' + n + ' noches)\\nHabitación Nube\\nNombre Persona Inventada\\nImporte de la reserva 100,00 €\\n';
  $('#modalCentral').classList.add('show'); $('#modalCentral').style.display = 'block';
};
$('[data-dismiss]').onclick = () => { $('#modalCentral').classList.remove('show'); $('#modalCentral').style.display = 'none'; };
picker.value = es(S.inicio); pintar(S.inicio);
</script>`;

let servidor: Server;
let navegador: Browser;
let base = '';

before(async () => {
  servidor = createServer((_, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGINA));
  await new Promise<void>((r) => servidor.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/TCloudV2/`;
  navegador = await puppeteer.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  });
});
after(async () => {
  // Con una página colgada, el cierre normal de Chrome no termina nunca.
  await Promise.race([navegador?.close(), new Promise((r) => setTimeout(r, 3000))]);
  navegador?.process()?.kill('SIGKILL');
  servidor?.closeAllConnections();
  servidor?.close();
});

async function abrir(s: Simulacion): Promise<Page> {
  const page = await navegador.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(base + '#' + encodeURIComponent(JSON.stringify(s)));
  return page;
}
const centro = (page: Page) => page.evaluate(() => (window as any).centro as string);
const ESPERA = 60;

/** Pide las fechas en orden y devuelve cuáles dio por buenas; ninguna puede ser falsa. */
async function recorrer(s: Simulacion, fechas: string[]): Promise<boolean[]> {
  const page = await abrir(s);
  await reiniciarNavegacion(page.mainFrame());
  const out: boolean[] = [];
  for (const f of fechas) {
    const ok = await goToFecha(page.mainFrame(), f, ESPERA);
    if (ok) assert.equal(await centro(page), f, `dio por buena ${f} sin estar en ella`);
    out.push(ok);
  }
  await page.close();
  return out;
}

const HOY: Reserva[] = [
  { id: '1', desde: '2026-12-26', hasta: '2026-12-27' },
  { id: '2', desde: '2027-01-04', hasta: '2027-01-08' },
];

test('26/12: la misma y única reserva en dos ventanas seguidas no se salta', async () => {
  const r = await recorrer(
    { inicio: '2026-12-26', reservas: [...HOY, { id: '3', desde: '2027-06-21', hasta: '2027-06-23' }] },
    ['2026-12-29', '2027-06-08', '2027-06-22', '2027-07-06'],
  );
  assert.deepEqual(r, [true, true, true, true]);
});

test('08/11: si el planning no se mueve, la ventana NO se da por buena', async () => {
  const reservas = [
    { id: '1', desde: '2026-06-01', hasta: '2026-06-04' },
    { id: '2', desde: '2026-06-18', hasta: '2026-06-20' },
    { id: '3', desde: '2026-07-09', hasta: '2026-07-10' },
    { id: '4', desde: '2026-07-14', hasta: '2026-07-20' },
  ];
  const fechas = ['2026-06-05', '2026-06-19', '2026-07-03', '2026-07-17'];
  assert.deepEqual(await recorrer({ inicio: '2026-05-20', reservas, ignora: { '2026-07-03': null } }, fechas), [true, true, false, true]);
  // Si solo falla las primeras veces, se recupera.
  assert.deepEqual(await recorrer({ inicio: '2026-05-20', reservas, ignora: { '2026-07-03': 2 } }, fechas), [true, true, true, true]);
});

test('planning muerto: no se da por buena ninguna ventana, tampoco la primera', async () => {
  assert.deepEqual(await recorrer({ inicio: '2026-12-23', reservas: HOY, muerto: true }, ['2026-12-01', '2026-12-15']), [false, false]);
});

test('dos ventanas vacías seguidas: buenas si se mueve, no si se queda parado', async () => {
  const reservas = [...HOY, { id: '3', desde: '2027-03-20', hasta: '2027-03-22' }];
  const fechas = ['2026-12-29', '2027-02-01', '2027-02-15', '2027-03-15'];
  assert.deepEqual(await recorrer({ inicio: '2026-12-26', reservas }, fechas), [true, true, true, true]);
  assert.deepEqual(
    await recorrer({ inicio: '2026-12-26', reservas, ignora: { '2027-02-15': null } }, fechas),
    [true, true, false, true],
  );
});

test('única reserva al final de la ventana (22 días después)', async () => {
  const r = await recorrer(
    { inicio: '2026-12-26', reservas: [...HOY, { id: '3', desde: '2027-05-23', hasta: '2027-05-25' }] },
    ['2026-12-29', '2027-05-01'],
  );
  assert.deepEqual(r, [true, true]);
});

test('rejilla lenta: espera a que repinte', async () => {
  const r = await recorrer(
    { inicio: '2026-12-26', latenciaMs: ESPERA * 1.6, reservas: [...HOY, { id: '3', desde: '2027-06-21', hasta: '2027-06-23' }] },
    ['2026-12-29', '2027-06-08', '2027-06-22'],
  );
  assert.deepEqual(r, [true, true, true]);
});

// Pasadas enteras. Las fechas son relativas a hoy porque el recorrido lo es.
const enDias = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

test('pasada entera con pocas reservas: completa y con todas leídas', async () => {
  const page = await abrir({
    inicio: enDias(0),
    reservas: [
      { id: '1', desde: enDias(1), hasta: enDias(3) },
      { id: '2', desde: enDias(75), hasta: enDias(76) },
    ],
  });
  const r = await scrapePlanning(page, { monthsBack: 0, monthsAhead: 4 });
  await page.close();
  assert.equal(r.reconciliacion.completa, true);
  assert.deepEqual(r.reservas.map((x) => x.id_reserva).sort(), ['9999-1', '9999-2']);
});

test('una ficha que cuelga la página: corta, conserva lo leído y no reconcilia', async () => {
  const page = await abrir({
    inicio: enDias(0),
    reservas: [
      { id: '1', desde: enDias(1), hasta: enDias(2) },
      { id: '2', desde: enDias(40), hasta: enDias(41), colgar: true },
      { id: '3', desde: enDias(70), hasta: enDias(71) },
    ],
  });
  const entregadas: string[] = [];
  const r = await scrapePlanning(page, {
    monthsBack: 0,
    monthsAhead: 4,
    limitePasoMs: 15_000,
    onMonthComplete: async (x) => { entregadas.push(...x.map((y) => y.id_reserva)); },
  });
  assert.equal(r.reconciliacion.completa, false);
  assert.deepEqual(r.reservas.map((x) => x.id_reserva), ['9999-1']);
  assert.deepEqual(entregadas, ['9999-1']);
  assert.equal(r.reconciliacion.fallidas.length, 1);
});
