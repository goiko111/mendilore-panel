export const runtime = 'edge';

import Link from "next/link";
import { Suspense } from "react";
import { createAdminClient } from "@/lib/supabase/server";
import { fetchGA4Snapshot } from "@/lib/ga4-oauth";
import { LineChart as LineChartIcon } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { PageHeader, EmptyState, StatCard } from "@/components/page-header";
import { formatCurrency, formatPercent, formatDate } from "@/lib/utils";
import { MetricasChart } from "./chart";
import { HABITACIONES_VALIDAS, canalLabel } from "@/lib/constants";
import { KPITooltip } from "@/components/kpi-tooltip";
import { inicioHistorico, mesYAnio, fechaCorta } from "@/lib/historico";

export const metadata = { title: "Métricas" };

type Period = "7d" | "30d" | "90d" | "365d";
const PERIODS: { key: Period; label: string; days: number }[] = [
  { key: "7d", label: "7 días", days: 7 },
  { key: "30d", label: "30 días", days: 30 },
  { key: "90d", label: "90 días", days: 90 },
  { key: "365d", label: "1 año", days: 365 }
];

// Atajos de fechas calculados dinámicamente respecto al "hoy" actual.
// Si la temporada ya pasó este año se salta al año siguiente automáticamente.
function calcularAtajos(today: Date): { key: string; label: string; desde: string; hasta: string }[] {
  const año = today.getFullYear();
  const fmt = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
  // Verano: 1 jul - 31 ago del año actual (o siguiente si ya pasó)
  let veranoY = año;
  const veranoFinDate = new Date(Date.UTC(año, 7, 31));
  if (today > veranoFinDate) veranoY = año + 1;
  // Navidad: 22 dic - 6 ene
  let navY = año;
  if (today > new Date(Date.UTC(año + 1, 0, 6))) navY = año + 1;
  // Semana Santa aproximada: 1ª quincena de abril del próximo año si ya pasó
  // (no calculo Gregoriana exacta — uso rango ámbar 20 mar - 12 abr).
  let ssY = año;
  if (today > new Date(Date.UTC(año, 3, 12))) ssY = año + 1;
  // Puente Constitución: 4-8 dic
  let constY = año;
  if (today > new Date(Date.UTC(año, 11, 8))) constY = año + 1;

  // Mes y año actual
  const m = today.getMonth(); // 0-indexed
  const ultimoDiaMes = new Date(Date.UTC(año, m + 1, 0)).getUTCDate();
  // El mismo mes un año antes (febrero de año bisiesto incluido)
  const ultimoDiaMesAnt = new Date(Date.UTC(año - 1, m + 1, 0)).getUTCDate();

  // "Año anterior" y "Mismo mes año anterior": los dos atajos que pidió Juan
  // el 21/11 para Métricas y la Comparativa YoY.
  return [
    { key: "mes", label: "Mes actual", desde: fmt(año, m + 1, 1), hasta: fmt(año, m + 1, ultimoDiaMes) },
    { key: "anio", label: "Año actual", desde: fmt(año, 1, 1), hasta: fmt(año, 12, 31) },
    { key: "mes_ant", label: "Mismo mes año anterior", desde: fmt(año - 1, m + 1, 1), hasta: fmt(año - 1, m + 1, ultimoDiaMesAnt) },
    { key: "anio_ant", label: "Año anterior", desde: fmt(año - 1, 1, 1), hasta: fmt(año - 1, 12, 31) },
    { key: "verano", label: `Verano ${veranoY}`, desde: fmt(veranoY, 7, 1), hasta: fmt(veranoY, 8, 31) },
    { key: "navidad", label: `Navidad ${navY}`, desde: fmt(navY, 12, 22), hasta: fmt(navY + 1, 1, 6) },
    { key: "ss", label: `Sem. Santa ${ssY}`, desde: fmt(ssY, 3, 20), hasta: fmt(ssY, 4, 12) },
    { key: "const", label: `Puente ${constY}`, desde: fmt(constY, 12, 4), hasta: fmt(constY, 12, 8) }
  ];
}

export default async function MetricasPage({ searchParams }: { searchParams: Promise<{ p?: string; desde?: string; hasta?: string; atajo?: string }> }) {
  const sp = await searchParams;
  const supabase = await createClient();
  const today = new Date();
  const ATAJOS = calcularAtajos(today);
  // Hoy en Mendilore: el servidor va en UTC y de 0 a 2 h daba el día anterior.
  const todayStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(today);
  const diaISO = (base: string, delta: number) => new Date(new Date(base).getTime() + delta * 86400_000).toISOString().slice(0, 10);
  const diasEntre = (a: string, b: string) => Math.round((new Date(b).getTime() - new Date(a).getTime()) / 86400_000) + 1;

  // Tres modos: (a) ?desde=YYYY-MM-DD&hasta=... — rango libre
  //             (b) ?atajo=verano|mes|anio|... — un atajo precomputado
  //             (c) ?p=7d|30d|90d|365d — lookback clásico (default)
  // "Últimos N días" son las N noches que acaban ayer. Antes iba de hace N días
  // a hoy, ambos incluidos: N+1 noches (feedback Juan sep: 39/48 = 81,2 %
  // frente a 37/42 = 88,1 %).
  let desde: string, hasta: string, lookbackDays: number;
  let selected: Period | null = null;
  let atajoActivo: string | null = null;

  if (sp.desde && sp.hasta && /^\d{4}-\d{2}-\d{2}$/.test(sp.desde) && /^\d{4}-\d{2}-\d{2}$/.test(sp.hasta)) {
    desde = sp.desde;
    hasta = sp.hasta;
    lookbackDays = Math.max(1, diasEntre(desde, hasta));
  } else if (sp.atajo) {
    const a = ATAJOS.find(x => x.key === sp.atajo);
    if (a) {
      desde = a.desde;
      hasta = a.hasta;
      atajoActivo = a.key;
      lookbackDays = Math.max(1, diasEntre(desde, hasta));
    } else {
      selected = "30d";
      lookbackDays = 30;
      desde = diaISO(todayStr, -lookbackDays);
      hasta = diaISO(todayStr, -1);
    }
  } else {
    selected = (PERIODS.find(p => p.key === sp.p)?.key ?? "30d") as Period;
    lookbackDays = PERIODS.find(p => p.key === selected)!.days;
    desde = diaISO(todayStr, -lookbackDays);
    hasta = diaISO(todayStr, -1);
  }
  // Rango extendido para el gráfico: 60d atrás → 90d adelante (cubre histórico + pipeline)
  const desdeChart = diaISO(todayStr, -60);
  const hastaChart = diaISO(todayStr, 90);
  // Días del periodo que ya han pasado (las tarjetas solo suman hasta hoy)
  const diasMostrados = hasta < todayStr ? lookbackDays : Math.max(0, diasEntre(desde, todayStr));

  // KPIs últimos N días (sin futuro)
  const { data: metricasPeriodo } = await supabase
    .from("metricas_dia")
    .select("*")
    .gte("fecha", desde)
    .lte("fecha", hasta)
    .lte("fecha", todayStr)
    .order("fecha", { ascending: true });

  // KPIs mismo período año anterior (comparativa): las mismas fechas un año
  // antes, como la Comparativa YoY. Antes se contaba hacia atrás desde hoy, así
  // que con un atajo o un rango libre se comparaba con otras fechas.
  const unAñoAntes = (s: string) => { const d = new Date(s); d.setUTCFullYear(d.getUTCFullYear() - 1); return d.toISOString().slice(0, 10); };
  const desdeYA = unAñoAntes(desde);
  const hastaYA = unAñoAntes(hasta < todayStr ? hasta : todayStr);
  const { data: metricasYA } = await supabase
    .from("metricas_dia")
    .select("*")
    .gte("fecha", desdeYA)
    .lte("fecha", hastaYA);

  // Datos para el gráfico (rango extendido)
  const { data: metricasChart } = await supabase
    .from("metricas_dia")
    .select("fecha, occupancy_pct, adr, revpar, ingresos_dia, habitaciones_ocupadas")
    .gte("fecha", desdeChart)
    .lte("fecha", hastaChart)
    .order("fecha", { ascending: true });

  // Agregados último período
  // Mismas fórmulas que la Comparativa YoY (api/metricas/rango-yoy): así las
  // dos pantallas dan el mismo número para el mismo periodo.
  //   · Ocupación = noches vendidas ÷ (6 habitaciones × días del periodo)
  //   · ADR       = ingresos de ALOJAMIENTO ÷ noches vendidas (sin consumos)
  const alojamientoDe = (m: any) => Number(m.ingresos_alojamiento ?? m.ingresos_dia ?? 0);
  const totalIngresos = (metricasPeriodo ?? []).reduce((sum, m) => sum + Number(m.ingresos_dia ?? 0), 0);
  const totalAlojamiento = (metricasPeriodo ?? []).reduce((sum, m) => sum + alojamientoDe(m), 0);
  const totalNoches = (metricasPeriodo ?? []).reduce((sum, m) => sum + Number(m.habitaciones_ocupadas ?? 0), 0);
  // Desde cuándo hay datos cargados (lib/historico.ts, feedback Juan 21/11).
  // Los días anteriores no tienen datos: no cuentan como días disponibles, o la
  // ocupación de "Año anterior" salía al 32,6 % (713 noches ÷ 365 días) en vez
  // del 55,5 % real de junio a diciembre, cuando el histórico empezaba en junio de 2025.
  const historicoDesde = await inicioHistorico(supabase);
  const diasPeriodo = Math.max(1, (metricasPeriodo ?? []).filter((m) => !historicoDesde || String(m.fecha) >= historicoDesde).length);
  const occupancyMedia = Math.min(100, (totalNoches / (HABITACIONES_VALIDAS.length * diasPeriodo)) * 100);
  const adrMedio = totalNoches > 0 ? totalAlojamiento / totalNoches : 0;

  // Comparativa año anterior
  const totalIngresosYA = (metricasYA ?? []).reduce((sum, m) => sum + Number(m.ingresos_dia ?? 0), 0);
  const totalAlojamientoYA = (metricasYA ?? []).reduce((sum, m) => sum + alojamientoDe(m), 0);
  const totalNochesYA = (metricasYA ?? []).reduce((sum, m) => sum + Number(m.habitaciones_ocupadas ?? 0), 0);
  const diasYA = Math.max(1, metricasYA?.length ?? 0);
  const occupancyYA = Math.min(100, (totalNochesYA / (HABITACIONES_VALIDAS.length * diasYA)) * 100);
  const adrYA = totalNochesYA > 0 ? totalAlojamientoYA / totalNochesYA : 0;

  function varPct(now: number, before: number): string | null {
    if (!before || before === 0) return null;
    const d = ((now - before) / before) * 100;
    const sign = d > 0 ? "+" : "";
    return `${sign}${d.toFixed(1)}%`;
  }
  // Si el mismo periodo del año anterior empieza antes de los datos cargados, la comparativa sale contra días vacíos (feedback Juan 21/11:
  // "Año actual" daba +63 % porque 2025 no tiene enero a mayo). Sin comparativa
  // en ese caso, y aviso si el propio periodo empieza antes de los datos.
  const anteriorIncompleto = historicoDesde !== null && desdeYA < historicoDesde;
  const periodoIncompleto = historicoDesde !== null && desde < historicoDesde;
  const hayComparativa = totalNochesYA > 0 && !anteriorIncompleto;

  // ===========================
  // KPIs MrPlan: Lead time, ALOS, Cancel rate, Pace, Channel mix
  // ===========================
  // Feedback Juan 10.08: ALOS y antelación deben responder al periodo seleccionado
  const hace7d = diaISO(todayStr, -7);
  const inicioMes = `${todayStr.slice(0, 8)}01`;
  const finMes = new Date(Date.UTC(Number(todayStr.slice(0, 4)), Number(todayStr.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const en30d = diaISO(todayStr, 30);
  const en60d = diaISO(todayStr, 60);
  const en90d = diaISO(todayStr, 90);

  // Lead time: reservas CREADAS en el periodo · ALOS: reservas con CHECK-IN en el periodo
  // Antelación con fecha_reserva (la fecha de reserva que da MisterPlan).
  // Antes se usaba creado_en, que es cuándo el robot insertó la fila: tras
  // cada recarga del histórico el resultado no tenía ningún sentido.
  const { data: leadRows } = await supabase
    .from("reservas")
    .select("fecha_in, fecha_out, noches, fecha_reserva, estado_cobro")
    .gte("fecha_reserva", desde)
    .lt("fecha_reserva", diaISO(hasta, 1))
    .not("estado_reserva", "in", "(cancelada,no_show)")
    .in("habitacion", HABITACIONES_VALIDAS as unknown as string[]);
  const { data: alosRows } = await supabase
    .from("reservas")
    .select("noches")
    .gte("fecha_in", desde)
    .lte("fecha_in", hasta)
    .not("estado_reserva", "in", "(cancelada,no_show)")
    .in("habitacion", HABITACIONES_VALIDAS as unknown as string[]);
  const leadTimes = (leadRows ?? [])
    // Si MisterPlan no dio fecha de reserva, el robot pone la de entrada: fuera.
    .filter((r) => String(r.fecha_reserva ?? "").slice(0, 10) !== String(r.fecha_in))
    .map((r) => {
      const ci = new Date(r.fecha_in as string).getTime();
      const ca = new Date(r.fecha_reserva as string).getTime();
      return (ci - ca) / 86400_000;
    })
    .filter((d) => d >= 0 && d <= 365);
  const leadTimeMedio = leadTimes.length > 0 ? leadTimes.reduce((a, b) => a + b, 0) / leadTimes.length : 0;
  // ALOS — Average Length of Stay (basado en col 'noches' que ya tenemos)
  const nochesArr = (alosRows ?? []).map((r) => Number(r.noches ?? 0)).filter((n) => n > 0);
  const alosMedio = nochesArr.length > 0 ? nochesArr.reduce((a, b) => a + b, 0) / nochesArr.length : 0;

  // Cancel rate: este mes natural
  const { data: mesRows } = await supabase
    .from("reservas")
    .select("estado_reserva")
    .gte("fecha_in", inicioMes)
    .lte("fecha_in", finMes)
    .in("habitacion", HABITACIONES_VALIDAS as unknown as string[]);
  const totalMes = (mesRows ?? []).length;
  const canceladasMes = (mesRows ?? []).filter((r) => r.estado_reserva === "cancelada" || r.estado_reserva === "no_show").length;
  const cancelRate = totalMes > 0 ? (canceladasMes / totalMes) * 100 : 0;

  // Pace 30/60/90: reservas futuras por ventana
  const { data: paceFuturasAll } = await supabase
    .from("reservas")
    .select("id, importe_total, fecha_in")
    .gte("fecha_in", todayStr)
    .lte("fecha_in", en90d)
    .not("estado_reserva", "in", "(cancelada,no_show)")
    .in("habitacion", HABITACIONES_VALIDAS as unknown as string[]);
  const pace30 = (paceFuturasAll ?? []).filter(r => (r.fecha_in as string) <= en30d).length;
  const pace60 = (paceFuturasAll ?? []).filter(r => (r.fecha_in as string) <= en60d).length;
  const pace90 = (paceFuturasAll ?? []).length;
  const paceRev90 = (paceFuturasAll ?? []).reduce((s, r) => s + Number(r.importe_total ?? 0), 0);

  // Pace 7d → futuro (bookings creados últimos 7d)
  const { data: paceRows } = await supabase
    .from("reservas")
    .select("id, id_externo_misterplan, importe_total, fecha_in")
    .gte("fecha_reserva", hace7d)
    .gte("fecha_in", todayStr)
    .not("estado_reserva", "in", "(cancelada,no_show)")
    .in("habitacion", HABITACIONES_VALIDAS as unknown as string[]);
  const paceCount = new Set((paceRows ?? []).map((r) => r.id_externo_misterplan ?? r.id)).size;
  const paceRevenue = (paceRows ?? []).reduce((sum, r) => sum + Number(r.importe_total ?? 0), 0);

  // Channel mix del periodo elegido. Antes: últimos 30 días fijos, importe
  // ENTERO de las reservas con entrada en esos días y una "reserva" por
  // habitación (feedback Juan nov: Teléfono 10.206 € con 11 frente a Booking
  // 7.767 € con 22). Ahora, como Métricas: solo las noches que caen en el
  // periodo, alojamiento de esas noches (importe ÷ noches) y reservas distintas.
  const hastaCanal = hasta < todayStr ? hasta : todayStr;
  const canalRows: any[] = [];
  for (let i = 0; ; i += 1000) {
    const { data } = await supabase
      .from("reservas")
      .select("canal, fecha_in, fecha_out, noches, importe_alojamiento, id, id_externo_misterplan")
      .lte("fecha_in", hastaCanal)
      .gt("fecha_out", desde)
      .not("estado_reserva", "in", "(cancelada,no_show)")
      .in("habitacion", HABITACIONES_VALIDAS as unknown as string[])
      .range(i, i + 999);
    canalRows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  const canalMap = new Map<string, { reservas: Set<string>; noches: number; revenue: number }>();
  const finPeriodo = diaISO(hastaCanal, 1);
  for (const r of canalRows) {
    const ini = r.fecha_in > desde ? r.fecha_in : desde;
    const fin = r.fecha_out < finPeriodo ? r.fecha_out : finPeriodo;
    const noches = Math.round((new Date(fin).getTime() - new Date(ini).getTime()) / 86400_000);
    if (noches <= 0 || !Number(r.noches)) continue;
    const k = (r.canal as string) || "Sin canal";
    const acc = canalMap.get(k) ?? { reservas: new Set<string>(), noches: 0, revenue: 0 };
    acc.reservas.add(r.id_externo_misterplan || r.id);
    acc.noches += noches;
    acc.revenue += (Number(r.importe_alojamiento ?? 0) / Number(r.noches)) * noches;
    canalMap.set(k, acc);
  }
  const channelMix = Array.from(canalMap.entries())
    .map(([canal, v]) => ({ canal, count: v.reservas.size, noches: v.noches, revenue: v.revenue, adr: v.noches ? v.revenue / v.noches : 0 }))
    .sort((a, b) => b.revenue - a.revenue);
  const totalChannelRevenue = channelMix.reduce((s, c) => s + c.revenue, 0);
  const totalChannelReservas = channelMix.reduce((s, c) => s + c.count, 0);
  const totalChannelNoches = channelMix.reduce((s, c) => s + c.noches, 0);

  // Heatmap calendar — próximos 90 días con ocupación
  const { data: futureCal } = await supabase
    .from("metricas_dia")
    .select("fecha, occupancy_pct")
    .gte("fecha", todayStr)
    .lte("fecha", en90d)
    .order("fecha", { ascending: true });
  // Mapa fecha → pct
  const calMap = new Map<string, number>();
  (futureCal ?? []).forEach((m) => calMap.set(m.fecha as string, Number(m.occupancy_pct ?? 0)));

  // Recortar el rango del gráfico
  const diasConDatos = (metricasChart ?? []).filter((m) => Number(m.habitaciones_ocupadas ?? 0) > 0);
  const datosChart = (() => {
    if (!metricasChart || metricasChart.length === 0) return [];
    if (diasConDatos.length === 0) return metricasChart;
    const primero = diasConDatos[0].fecha;
    const ultimoIdx = diasConDatos.length - 1;
    const ultimo = diasConDatos[ultimoIdx].fecha;
    const ultimoExtendido = new Date(new Date(ultimo).getTime() + 7 * 86400_000).toISOString().slice(0, 10);
    return metricasChart.filter((m) => m.fecha >= primero && m.fecha <= ultimoExtendido);
  })();

  // Agregar por semana
  const porSemana = (() => {
    const map = new Map<string, { fecha: string; occupancy_pct: number; adr: number; revpar: number; ingresos_dia: number; habitaciones_ocupadas: number; count: number }>();
    datosChart.forEach((m) => {
      const d = new Date(m.fecha);
      const dia = d.getUTCDay();
      const offset = dia === 0 ? -6 : 1 - dia;
      const lunes = new Date(d.getTime() + offset * 86400_000).toISOString().slice(0, 10);
      const acc = map.get(lunes) ?? { fecha: lunes, occupancy_pct: 0, adr: 0, revpar: 0, ingresos_dia: 0, habitaciones_ocupadas: 0, count: 0 };
      acc.occupancy_pct += Number(m.occupancy_pct ?? 0);
      acc.adr += Number(m.adr ?? 0) * Number(m.habitaciones_ocupadas ?? 0); // = alojamiento del día
      acc.revpar += Number(m.revpar ?? 0);
      acc.ingresos_dia += Number(m.ingresos_dia ?? 0);
      acc.habitaciones_ocupadas += Number(m.habitaciones_ocupadas ?? 0);
      acc.count += 1;
      map.set(lunes, acc);
    });
    return Array.from(map.values())
      .map((s) => ({
        fecha: s.fecha,
        occupancy_pct: s.count > 0 ? s.occupancy_pct / s.count : 0,
        // ADR solo alojamiento, como las tarjetas (antes dividía ingresos con consumos)
        adr: s.habitaciones_ocupadas > 0 ? s.adr / s.habitaciones_ocupadas : 0,
        revpar: s.count > 0 ? s.revpar / s.count : 0,
        ingresos_semana: s.ingresos_dia,
        noches: s.habitaciones_ocupadas
      }))
      .sort((a, b) => a.fecha.localeCompare(b.fecha));
  })();

  return (
    <div>
      <PageHeader
        title="Métricas"
        description={`KPIs · período seleccionado · Casa Mendilore`}
      />

      {/* Selector lookback + atajos */}
      <div className="flex flex-wrap items-start gap-3 mb-5">
        <div className="flex items-center gap-1 bg-muted/40 rounded-lg p-1 border border-border w-fit">
          {PERIODS.map((p) => (
            <Link
              key={p.key}
              href={`/metricas?p=${p.key}`}
              className={`px-3 py-1.5 text-xs font-medium rounded transition ${
                selected === p.key
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground hover:bg-muted"
              }`}
            >
              {p.label}
            </Link>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-muted-foreground uppercase tracking-wider mr-1">Atajos:</span>
          {ATAJOS.map((a) => (
            <Link
              key={a.key}
              href={`/metricas?atajo=${a.key}`}
              className={`px-2.5 py-1 text-[11px] font-medium rounded border transition ${
                atajoActivo === a.key
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-card text-muted-foreground border-border hover:text-foreground hover:bg-muted"
              }`}
              title={`${a.desde} → ${a.hasta}`}
            >
              {a.label}
            </Link>
          ))}
        </div>
        {/* Fechas libres, como en la Comparativa YoY (feedback Juan nov). Formulario
            GET: carga /metricas?desde=…&hasta=…, que ya se aceptaba por URL. */}
        <form method="get" action="/metricas" className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-muted-foreground uppercase tracking-wider mr-1">Fechas:</span>
          <input type="date" name="desde" defaultValue={desde} required className="px-2 py-1 text-[11px] rounded border border-border bg-card text-foreground" />
          <span className="text-[11px] text-muted-foreground">→</span>
          <input type="date" name="hasta" defaultValue={hasta} required className="px-2 py-1 text-[11px] rounded border border-border bg-card text-foreground" />
          <button type="submit" className="px-2.5 py-1 text-[11px] font-medium rounded border border-border bg-card text-foreground hover:bg-muted">Aplicar</button>
        </form>
        <div className="text-[11px] text-muted-foreground self-center">
          Rango: <strong className="text-foreground">{desde}</strong> → <strong className="text-foreground">{hasta}</strong> ({lookbackDays} días{diasMostrados < lookbackDays ? `, ${diasMostrados} ya pasados` : ""})
        </div>
        {periodoIncompleto && historicoDesde && (
          <div className="basis-full text-[11px] text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900 rounded px-2.5 py-1.5">
            Los datos cargados de MisterPlan empiezan en {mesYAnio(historicoDesde)}: lo anterior no está en el panel, así que este periodo sale corto. La ocupación solo cuenta los días desde el {fechaCorta(historicoDesde)}.
          </div>
        )}
      </div>

      {/* Nav de secciones — Bloque 8 */}
      <nav className="flex flex-wrap items-center gap-2 mb-6 pb-3 border-b border-border sticky top-0 bg-background/95 backdrop-blur z-30 pt-1">
        <span className="text-[10px] uppercase tracking-wider text-muted-foreground mr-1">Ir a:</span>
        <a href="#operativa" className="text-xs font-medium px-2.5 py-1 rounded border border-border bg-card hover:bg-muted text-foreground transition">1. Operativa</a>
        <a href="#yoy" className="text-xs font-medium px-2.5 py-1 rounded border border-border bg-card hover:bg-muted text-foreground transition">2. Año anterior (YoY)</a>
        <a href="#canales" className="text-xs font-medium px-2.5 py-1 rounded border border-border bg-card hover:bg-muted text-foreground transition">3. Canales</a>
        <a href="#resto" className="text-xs font-medium px-2.5 py-1 rounded border border-border bg-card hover:bg-muted text-foreground transition">4. Resto</a>
      </nav>

      {/* ============ 1. SECCION OPERATIVA ============ */}
      <section id="operativa" className="scroll-mt-20 mb-8">
        <h2 className="text-sm font-semibold text-foreground uppercase tracking-wider mb-3 flex items-center gap-2">
          <span className="inline-flex items-center justify-center size-5 rounded-full bg-primary text-primary-foreground text-[10px] font-bold">1</span>
          Operativa
          <span className="text-[10px] font-normal text-muted-foreground normal-case tracking-normal">— Ocupacion, ADR, ingresos y noches vendidas del periodo seleccionado</span>
        </h2>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <StatCard label="Ocupación media" value={formatPercent(occupancyMedia)} hint={hayComparativa ? `${varPct(occupancyMedia, occupancyYA) ?? "—"} vs año anterior` : `${diasPeriodo} días${diasPeriodo < diasMostrados ? " con datos" : ""}`} tooltip={{ mide: "Porcentaje medio de habitaciones ocupadas en el periodo seleccionado.", calculo: "noches vendidas ÷ (6 habitaciones × días del periodo) × 100", origen: "MisterPlan", sistemas: "MrPlan → robot → BD del panel" }} />
        <StatCard label="ADR medio" value={formatCurrency(adrMedio)} hint={hayComparativa ? `${varPct(adrMedio, adrYA) ?? "—"} vs año anterior` : `${totalNoches} noches`} tooltip={{ mide: "ADR (Average Daily Rate) — precio medio por habitación vendida en el periodo.", calculo: "ingresos de alojamiento del periodo ÷ noches vendidas. Sin consumos ni extras.", origen: "MisterPlan", sistemas: "MrPlan → robot → BD del panel" }} />
        <StatCard label="Ingresos del periodo" value={formatCurrency(totalIngresos)} hint={hayComparativa ? `${varPct(totalIngresos, totalIngresosYA) ?? "—"} vs año anterior` : "Suma diaria"} tooltip={{ mide: "Ingresos producidos en las noches del periodo seleccionado (alojamiento y consumos), con IVA, como el «Importe total» de las facturas de MisterPlan. No es la suma de las facturas del periodo: MisterPlan factura la estancia entera, normalmente el día de salida.", calculo: "Alojamiento repartido entre las noches de cada estancia + consumos en el día en que se hicieron, para las noches del periodo.", origen: "MisterPlan", sistemas: "MrPlan → robot → BD del panel" }} />
        <StatCard label="Noches vendidas" value={String(totalNoches)} hint={hayComparativa ? `${varPct(totalNoches, totalNochesYA) ?? "—"} vs año anterior` : `De ${diasPeriodo * 6} disponibles`} tooltip={{ mide: "Noches de habitación vendidas en el periodo, hasta hoy.", calculo: "Cada habitación ocupada cada noche del periodo cuenta una noche. Sin anuladas ni no-show. Una estancia que empieza antes o acaba después del periodo solo cuenta sus noches dentro.", origen: "MisterPlan", sistemas: "MrPlan → robot → BD del panel" }} />
      </div>

      {!hayComparativa && (
        <div className="text-xs text-muted-foreground italic mb-6 px-1">
          {anteriorIncompleto && historicoDesde
            ? `Sin comparativa con el año anterior: el mismo periodo un año antes empieza el ${fechaCorta(desdeYA)} y los datos cargados empiezan en ${mesYAnio(historicoDesde)}.`
            : "Sin datos del año anterior para este periodo."}
        </div>
      )}

      {/* KPIs operacionales MrPlan */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-6">
        <StatCard
          label="Antelación media de reserva"
          value={leadTimes.length > 0 ? `${leadTimeMedio.toFixed(1)} d` : "—"}
          hint={leadTimes.length > 0 ? `${leadTimes.length} reservas hechas en el periodo` : "Sin reservas hechas en el periodo"}
          tooltip={{
            mide: "Cuánto tiempo antes del check-in se hacen las reservas, de media. Indica cuánta visibilidad de futuro tenéis.",
            calculo: "Para las reservas HECHAS en el periodo elegido (fecha de reserva entre desde y hasta): días entre la fecha de reserva en MisterPlan y la fecha de entrada. Se promedia por habitación. Quedan fuera las fichas sin fecha de reserva.",
            origen: "MisterPlan — campo «Fecha Reserva» de cada ficha.",
            sistemas: "MrPlan → robot → BD del panel. Cuanto más alto el número, más planificado el negocio.",
          }}
        />
        <StatCard
          label="Estancia media (ALOS)"
          value={alosMedio > 0 ? `${alosMedio.toFixed(1)} noches` : "—"}
          hint={alosMedio > 0 ? `${nochesArr.length} estancias con entrada en el periodo` : "Sin entradas en el periodo"}
          tooltip={{
            mide: "ALOS (Average Length of Stay) — cuántas noches dura cada estancia, de media. Importante porque a más noches, menos rotación de limpieza y mejor margen operativo.",
            calculo: "Media de noches de las estancias que ENTRAN en el periodo elegido, por habitación (una reserva de dos habitaciones y 4 noches cuenta como dos estancias de 4 noches). Sin anuladas ni no-show.",
            origen: "MisterPlan — cada reserva trae sus noches calculadas (fecha_out - fecha_in).",
            sistemas: "MrPlan → robot → BD del panel.",
          }}
        />
        <StatCard
          label="Cancel rate (mes)"
          value={totalMes > 0 ? `${cancelRate.toFixed(1)}%` : "—"}
          hint={totalMes > 0 ? `${canceladasMes} de ${totalMes}` : "Sin reservas"}
          tooltip={{
            mide: "Porcentaje de reservas con entrada este mes que se han anulado.",
            calculo: "(reservas anuladas + no-show con entrada este mes) ÷ (total con entrada este mes) × 100",
            origen: "MisterPlan. Ojo: solo cuenta las anuladas DESPUÉS de haber entrado en el panel — si una reserva se anula antes de la primera sincronización, el panel nunca la llega a ver.",
            sistemas: "MrPlan → robot → BD del panel. Si sube respecto al histórico, suele ser señal de problema con un canal o política.",
          }}
        />
        <StatCard
          label="Ritmo de reservas (últimos 7d)"
          value={String(paceCount)}
          hint={paceCount > 0 ? `${formatCurrency(paceRevenue)} en cartera` : "Sin nuevas reservas"}
          tooltip={{
            mide: "Cuántas reservas nuevas han entrado en los últimos 7 días (hechas, no llegadas). No depende del periodo elegido.",
            calculo: "Reservas cuya fecha de reserva en MisterPlan es de los últimos 7 días y con entrada desde hoy. Una reserva de varias habitaciones cuenta una. La cartera es la suma de su importe total.",
            origen: "MisterPlan — campo «Fecha Reserva» de cada ficha.",
            sistemas: "MrPlan → robot → BD del panel. Útil para ver si esta semana está entrando más o menos volumen que la anterior.",
          }}
        />
      </div>

      </section>

      {/* ============ 2. SECCION YoY ============ */}
      <section id="yoy" className="scroll-mt-20 mb-8">
        <h2 className="text-sm font-semibold text-foreground uppercase tracking-wider mb-3 flex items-center gap-2">
          <span className="inline-flex items-center justify-center size-5 rounded-full bg-primary text-primary-foreground text-[10px] font-bold">2</span>
          Ano anterior (YoY)
          <span className="text-[10px] font-normal text-muted-foreground normal-case tracking-normal">— Comparativa vs mismo periodo del ano anterior</span>
        </h2>
        {hayComparativa ? (
          <div className="bg-card border border-border rounded-xl p-5 mb-6">
            <p className="text-xs text-muted-foreground mb-3">
              Las variaciones YoY aparecen como hints debajo de cada KPI principal en la seccion Operativa. Para tener cobertura completa de YoY hace falta haber cargado al menos 12 meses de historico desde MisterPlan.
            </p>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="rounded-lg border border-border p-3">
                <div className="text-[11px] uppercase tracking-wide text-muted-foreground">Ocupacion</div>
                <div className="text-sm font-semibold text-foreground mt-1">{varPct(occupancyMedia, occupancyYA) ?? "—"}</div>
                <div className="text-[10px] text-muted-foreground">{formatPercent(occupancyYA)} hace 1 año</div>
              </div>
              <div className="rounded-lg border border-border p-3">
                <div className="text-[11px] uppercase tracking-wide text-muted-foreground">ADR</div>
                <div className="text-sm font-semibold text-foreground mt-1">{varPct(adrMedio, adrYA) ?? "—"}</div>
                <div className="text-[10px] text-muted-foreground">{formatCurrency(adrYA)} hace 1 año</div>
              </div>
              <div className="rounded-lg border border-border p-3">
                <div className="text-[11px] uppercase tracking-wide text-muted-foreground">Ingresos</div>
                <div className="text-sm font-semibold text-foreground mt-1">{varPct(totalIngresos, totalIngresosYA) ?? "—"}</div>
                <div className="text-[10px] text-muted-foreground">{formatCurrency(totalIngresosYA)} hace 1 año</div>
              </div>
              <div className="rounded-lg border border-border p-3">
                <div className="text-[11px] uppercase tracking-wide text-muted-foreground">Noches</div>
                <div className="text-sm font-semibold text-foreground mt-1">{varPct(totalNoches, totalNochesYA) ?? "—"}</div>
                <div className="text-[10px] text-muted-foreground">{totalNochesYA} hace 1 año</div>
              </div>
            </div>
          </div>
        ) : (
          <div className="bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900 rounded-xl p-5 mb-6">
            <div className="flex items-start gap-3">
              <div className="text-amber-700 dark:text-amber-400 text-lg leading-none">📊</div>
              <div className="text-xs">
                <div className="text-sm font-semibold text-foreground mb-1">Sin datos del año anterior para este periodo</div>
                <p className="text-muted-foreground leading-relaxed">
                  {anteriorIncompleto && historicoDesde
                    ? `El mismo periodo un año antes (${fechaCorta(desdeYA)} → ${fechaCorta(hastaYA)}) empieza antes de los datos cargados, que arrancan en ${mesYAnio(historicoDesde)}. Compararlo daría una subida que no es real.`
                    : "No hay noches del año anterior en estas fechas. Pasa también si el periodo elegido todavía no ha empezado."}
                </p>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* ============ 3. SECCION CANALES ============ */}
      <section id="canales" className="scroll-mt-20 mb-8">
        <h2 className="text-sm font-semibold text-foreground uppercase tracking-wider mb-3 flex items-center gap-2">
          <span className="inline-flex items-center justify-center size-5 rounded-full bg-primary text-primary-foreground text-[10px] font-bold">3</span>
          Canales
          <span className="text-[10px] font-normal text-muted-foreground normal-case tracking-normal">— Reparto de ingresos por canal de venta + pipeline futuro</span>
        </h2>

      {/* Booking pace 30/60/90 — pipeline futuro */}
      <div className="bg-card border border-border rounded-xl p-5 mb-6">
        <h2 className="text-base font-semibold text-foreground mb-1">Ritmo de reservas futuras</h2>
        <p className="text-xs text-muted-foreground mb-4">
          Habitaciones reservadas con entrada en cada ventana desde hoy (no depende del periodo elegido) · {formatCurrency(paceRev90)} en los próximos 90 días
        </p>
        <div className="grid grid-cols-3 gap-3">
          <div className="rounded-lg border border-border p-3 text-center">
            <div className="text-[11px] uppercase tracking-wide text-muted-foreground flex items-center">Próximos 30 d<KPITooltip mide="Habitaciones reservadas con entrada en los próximos 30 días." calculo="Reservas con entrada entre hoy y dentro de 30 días en las 6 habitaciones, sin anuladas ni no-show. Una fila por habitación." origen="MisterPlan" sistemas="MrPlan → robot → BD del panel" /></div>
            <div className="text-2xl font-semibold text-foreground mt-1">{pace30}</div>
            <div className="text-xs text-muted-foreground mt-0.5">reservas</div>
          </div>
          <div className="rounded-lg border border-border p-3 text-center">
            <div className="text-[11px] uppercase tracking-wide text-muted-foreground flex items-center">Próximos 60 d<KPITooltip mide="Habitaciones reservadas con entrada en los próximos 60 días." calculo="Reservas con entrada entre hoy y dentro de 60 días en las 6 habitaciones, sin anuladas ni no-show. Una fila por habitación." origen="MisterPlan" sistemas="MrPlan → robot → BD del panel" /></div>
            <div className="text-2xl font-semibold text-foreground mt-1">{pace60}</div>
            <div className="text-xs text-muted-foreground mt-0.5">reservas</div>
          </div>
          <div className="rounded-lg border border-border p-3 text-center">
            <div className="text-[11px] uppercase tracking-wide text-muted-foreground flex items-center">Próximos 90 d<KPITooltip mide="Habitaciones reservadas con entrada en los próximos 90 días." calculo="Reservas con entrada entre hoy y dentro de 90 días en las 6 habitaciones, sin anuladas ni no-show. Una fila por habitación." origen="MisterPlan" sistemas="MrPlan → robot → BD del panel" /></div>
            <div className="text-2xl font-semibold text-foreground mt-1">{pace90}</div>
            <div className="text-xs text-muted-foreground mt-0.5">reservas</div>
          </div>
        </div>
      </div>

      {/* Channel mix */}
      {channelMix.length > 0 && totalChannelRevenue > 0 && (
        <div className="bg-card border border-border rounded-xl p-5 mb-6">
          <h2 className="text-base font-semibold text-foreground mb-1 flex items-center">Reparto por canal — periodo elegido<KPITooltip mide="Por canal de venta (Booking, web propia, teléfono…): reservas, noches vendidas dentro del periodo, ingresos de alojamiento de esas noches y precio medio por noche." calculo="Solo las noches que caen en el periodo. Alojamiento de cada estancia ÷ sus noches × noches dentro del periodo (como Métricas). Sin consumos. Una reserva de varias habitaciones cuenta una vez; sus noches, por habitación. Sin anuladas." origen="MisterPlan — el campo canal de cada reserva" sistemas="MrPlan → robot → BD del panel · indica de dónde viene el dinero" /></h2>
          <p className="text-xs text-muted-foreground mb-1">
            {desde} → {hastaCanal} · {formatCurrency(totalChannelRevenue)} de alojamiento · {totalChannelNoches} noches · {totalChannelReservas} reservas
          </p>
          {/* Feedback Juan 21/11: los canales no sumaban "Ingresos del periodo".
              Los canales son solo alojamiento; la tarjeta suma también los
              consumos. Se pone la cuenta para que cuadre a la vista. Consumos =
              ingresos − alojamiento de los canales: así suma exacto (la vista
              redondea cada día al céntimo y deja unos céntimos de diferencia). */}
          <p className="text-xs text-muted-foreground mb-4">
            Más {formatCurrency(Math.max(0, totalIngresos - totalChannelRevenue))} de consumos, que no se reparten por canal: {formatCurrency(totalChannelRevenue)} + {formatCurrency(Math.max(0, totalIngresos - totalChannelRevenue))} = <strong className="text-foreground">{formatCurrency(totalIngresos)}</strong>, la cifra de «Ingresos del periodo».
          </p>
          <div className="space-y-3">
            {channelMix.map((c) => {
              const pct = (c.revenue / totalChannelRevenue) * 100;
              return (
                <div key={c.canal}>
                  <div className="flex items-center justify-between text-sm mb-1">
                    <span className="font-medium text-foreground">{canalLabel(c.canal)}</span>
                    <span className="text-muted-foreground tabular-nums">
                      {formatCurrency(c.revenue)} · {pct.toFixed(0)}% · {c.count} resv. · {c.noches} noches · {formatCurrency(c.adr)}/noche
                    </span>
                  </div>
                  <div className="h-2 bg-muted rounded-full overflow-hidden">
                    <div className="h-full bg-primary rounded-full" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      </section>

      {/* ============ 4. SECCION RESTO ============ */}
      <section id="resto" className="scroll-mt-20 mb-8">
        <h2 className="text-sm font-semibold text-foreground uppercase tracking-wider mb-3 flex items-center gap-2">
          <span className="inline-flex items-center justify-center size-5 rounded-full bg-primary text-primary-foreground text-[10px] font-bold">4</span>
          Resto
          <span className="text-[10px] font-normal text-muted-foreground normal-case tracking-normal">— Mapa de calor de ocupacion, visitas web (GA4) y grafico de evolucion</span>
        </h2>

      {/* Heatmap calendario ocupación próximos 90 días */}
      <div className="bg-card border border-border rounded-xl p-5 mb-6">
        <h2 className="text-base font-semibold text-foreground mb-1">Mapa de calor — ocupación próximos 90 días</h2>
        <p className="text-xs text-muted-foreground mb-4">
          Cada celda = 1 día · color verde más intenso = mayor ocupación · gris = ninguna habitación reservada
        </p>
        <div className="grid grid-cols-[repeat(15,minmax(0,1fr))] sm:grid-cols-[repeat(30,minmax(0,1fr))] gap-1">
          {Array.from({ length: 90 }, (_, i) => {
            const ds = diaISO(todayStr, i);
            const pct = calMap.get(ds);
            const intensity = pct === undefined ? 0 : Math.min(100, Math.round(pct));
            const bg = intensity === 0
              ? "bg-muted/40"
              : intensity < 25 ? "bg-emerald-100 dark:bg-emerald-950/40"
              : intensity < 50 ? "bg-emerald-200 dark:bg-emerald-900/50"
              : intensity < 75 ? "bg-emerald-400 dark:bg-emerald-700/70"
              : "bg-emerald-600 dark:bg-emerald-500";
            return (
              <div
                key={i}
                className={`aspect-square rounded-sm ${bg}`}
                title={`${ds} · ${pct ? formatPercent(pct) : "ninguna habitación reservada"}`}
              />
            );
          })}
        </div>
        <div className="flex items-center gap-2 mt-3 text-[11px] text-muted-foreground">
          <span>Menos</span>
          <div className="size-3 rounded-sm bg-muted/40"></div>
          <div className="size-3 rounded-sm bg-emerald-100 dark:bg-emerald-950/40"></div>
          <div className="size-3 rounded-sm bg-emerald-200 dark:bg-emerald-900/50"></div>
          <div className="size-3 rounded-sm bg-emerald-400 dark:bg-emerald-700/70"></div>
          <div className="size-3 rounded-sm bg-emerald-600 dark:bg-emerald-500"></div>
          <span>Más</span>
        </div>
      </div>
      {/* Visitas web GA4 — server-side con OAuth user-delegated */}
      <Suspense fallback={<div className="bg-card border border-border rounded-xl p-5 mb-6 text-sm text-muted-foreground">Cargando GA4...</div>}>
        <VisitasWebGA4 />
      </Suspense>


      {!porSemana || porSemana.length === 0 ? (
        <EmptyState
          title="Sin datos de métricas"
          description="Las métricas se calculan automáticamente desde la tabla de reservas. Importa o sincroniza reservas para ver gráficas."
          icon={<LineChartIcon className="size-5" />}
        />
      ) : (
        <div className="bg-card border border-border rounded-xl p-5">
          <h2 className="text-base font-semibold text-foreground mb-1">Evolución semanal</h2>
          <p className="text-xs text-muted-foreground mb-4">
            Ocupación %, ADR € y RevPAR € agregados por semana · {formatDate(porSemana[0].fecha)} → {formatDate(porSemana[porSemana.length - 1].fecha)}
          </p>
          <MetricasChart data={porSemana as any} />
        </div>
      )}
      </section>
    </div>
  );
}


async function VisitasWebGA4() {
  const supabase = createAdminClient();
  let data = null;
  let error = null;
  try {
    data = await fetchGA4Snapshot(supabase);
  } catch (e: any) {
    error = e?.message || "Error desconocido";
  }

  if (!data) {
    return (
      <div className="bg-gradient-to-br from-emerald-50 to-emerald-100/50 dark:from-emerald-950/30 dark:to-emerald-900/20 border border-emerald-200 dark:border-emerald-800 rounded-xl p-6 mb-6">
        <div className="flex items-start gap-4">
          <div className="size-12 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0">📊</div>
          <div className="flex-1 min-w-0">
            <h2 className="text-base font-semibold text-foreground mb-1">Visitas web — mendilore.com</h2>
            <p className="text-sm text-muted-foreground mb-4">
              Conecta tu cuenta Google con acceso a GA4 mendilore.com para ver sesiones, usuarios, top páginas y fuentes inline aquí.
            </p>
            <a href="/api/oauth/google/start" className="inline-flex items-center gap-2 bg-emerald-700 hover:bg-emerald-800 text-white font-medium px-4 py-2.5 rounded-lg transition shadow-sm">
              🔗 Conectar Google Analytics
            </a>
            {error && <p className="text-xs text-red-700 dark:text-red-400 mt-3">⚠️ {error.slice(0, 200)}</p>}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="bg-card border border-border rounded-xl p-5 mb-6">
      <div className="flex items-center justify-between gap-4 mb-4">
        <div>
          <h2 className="text-base font-semibold text-foreground mb-1">Visitas web — mendilore.com</h2>
          <p className="text-xs text-muted-foreground">Datos GA4 en directo · últimos 28 días</p>
        </div>
        <span className="text-[11px] text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/30 px-2 py-1 rounded-full font-medium">🟢 Conectado</span>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
        <div className="rounded-lg border border-border p-3">
          <div className="text-[11px] uppercase tracking-wide text-muted-foreground flex items-center">Sesiones<KPITooltip mide="Número de sesiones (visitas) a mendilore.com en los últimos 28 días." calculo="Google Analytics 4 — sessions metric, dimensión por fecha" origen="GA4 — propiedad de mendilore.com, autenticación OAuth con tu cuenta de Google" sistemas="GA4 Data API → OAuth user-delegated → panel server-side" /></div>
          <div className="text-2xl font-semibold text-foreground mt-1">{data.sesiones.toLocaleString("es-ES")}</div>
        </div>
        <div className="rounded-lg border border-border p-3">
          <div className="text-[11px] uppercase tracking-wide text-muted-foreground flex items-center">Usuarios<KPITooltip mide="Usuarios únicos que han entrado en mendilore.com en los últimos 28 días." calculo="GA4 — totalUsers metric" origen="GA4 (mendilore.com)" sistemas="GA4 Data API server-side. Cookies necesarias para identificar al mismo usuario en varias visitas." /></div>
          <div className="text-2xl font-semibold text-foreground mt-1">{data.usuarios.toLocaleString("es-ES")}</div>
        </div>
        <div className="rounded-lg border border-border p-3">
          <div className="text-[11px] uppercase tracking-wide text-muted-foreground flex items-center">Páginas vistas<KPITooltip mide="Páginas vistas totales en mendilore.com en los últimos 28 días." calculo="GA4 — screenPageViews metric" origen="GA4 (mendilore.com)" sistemas="GA4 Data API server-side · útil para ver si crece el interés en una página concreta" /></div>
          <div className="text-2xl font-semibold text-foreground mt-1">{data.pageviews.toLocaleString("es-ES")}</div>
        </div>
        <div className="rounded-lg border border-border p-3">
          <div className="text-[11px] uppercase tracking-wide text-muted-foreground flex items-center">Duración media<KPITooltip mide="Tiempo medio que dura una sesión en mendilore.com (segundos)." calculo="GA4 — averageSessionDuration metric" origen="GA4 (mendilore.com)" sistemas="GA4 Data API server-side · más tiempo = más interés / mejor contenido" /></div>
          <div className="text-2xl font-semibold text-foreground mt-1">{Math.round(data.duracionMedia)}s</div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
        <div>
          <div className="text-xs font-semibold text-foreground mb-2">Top páginas</div>
          <ul className="space-y-1.5">
            {data.topPaginas.length === 0 ? (<li className="text-xs text-muted-foreground italic">Sin datos</li>) :
              data.topPaginas.map((p: { ruta: string; views: number }) => (
                <li key={p.ruta} className="flex items-center justify-between text-xs">
                  <span className="truncate text-foreground">{p.ruta || "/"}</span>
                  <span className="shrink-0 ml-3 tabular-nums text-muted-foreground">{p.views}</span>
                </li>
              ))
            }
          </ul>
        </div>
        <div>
          <div className="text-xs font-semibold text-foreground mb-2">Fuentes de tráfico</div>
          <ul className="space-y-1.5">
            {data.topFuentes.length === 0 ? (<li className="text-xs text-muted-foreground italic">Sin datos</li>) :
              data.topFuentes.map((f: { fuente: string; sesiones: number }) => (
                <li key={f.fuente} className="flex items-center justify-between text-xs">
                  <span className="truncate text-foreground capitalize">{f.fuente || "(direct)"}</span>
                  <span className="shrink-0 ml-3 tabular-nums text-muted-foreground">{f.sesiones}</span>
                </li>
              ))
            }
          </ul>
        </div>
      </div>
    </div>
  );
}


