export const runtime = 'edge';
import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import { secretoDiagValido } from "@/lib/diag-secret";

// TEMPORAL · borrar al cerrar el proyecto (TRASPASO, sección 10).
//
// Las cargas del histórico del 22/11/2026 insertaron cientos de reservas
// antiguas y el trigger trg_notif_reserva_nueva (0011) creó un aviso
// «Nueva reserva» por cada una. Este endpoint los cuenta (por defecto) o los
// borra (ejecutar: true + esperado = el número contado), solo si:
//   - tipo = 'reserva_nueva'
//   - creada_en >= `desde` (inicio de la primera carga)
//   - fecha de entrada < `entradaAntesDe` (las reservas que ya estaban en el
//     panel antes de las cargas empiezan el 30/05/2025)
// No devuelve títulos: llevan el nombre del huésped.
export async function POST(req: Request) {
  if (!await secretoDiagValido(req.headers.get("x-admin-secret"))) {
    return NextResponse.json({ e: "x" }, { status: 401 });
  }
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const desde = typeof body.desde === "string" ? body.desde : "";
  const entradaAntesDe = typeof body.entradaAntesDe === "string" ? body.entradaAntesDe : "2025-05-30";
  const ejecutar = body.ejecutar === true;
  const esperado = typeof body.esperado === "number" ? body.esperado : null;
  if (!/^\d{4}-\d{2}-\d{2}T/.test(desde)) {
    return NextResponse.json({ error: "falta 'desde' (ISO con hora)" }, { status: 400 });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(entradaAntesDe)) {
    return NextResponse.json({ error: "'entradaAntesDe' debe ser AAAA-MM-DD" }, { status: 400 });
  }

  const s = createAdminClient();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const filtro = (q: any) => q
    .eq("tipo", "reserva_nueva")
    .gte("creada_en", desde)
    .lt("metadata->>fecha_in", entradaAntesDe);

  const { count, error } = await filtro(s.from("notificaciones").select("id", { count: "exact", head: true }));
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  const { data: primera } = await filtro(s.from("notificaciones").select("creada_en, metadata")).order("creada_en", { ascending: true }).limit(1);
  const { data: ultima } = await filtro(s.from("notificaciones").select("creada_en, metadata")).order("creada_en", { ascending: false }).limit(1);
  const { count: sinLeer } = await s.from("notificaciones").select("id", { count: "exact", head: true }).eq("leida", false);
  const resumen = {
    coinciden: count ?? 0,
    primera: primera?.[0] ? { creada_en: primera[0].creada_en, fecha_in: primera[0].metadata?.fecha_in } : null,
    ultima: ultima?.[0] ? { creada_en: ultima[0].creada_en, fecha_in: ultima[0].metadata?.fecha_in } : null,
    sin_leer_total: sinLeer ?? null,
  };
  if (!ejecutar) return NextResponse.json({ ok: true, simulado: true, desde, entradaAntesDe, ...resumen });

  if (esperado === null || esperado !== (count ?? 0)) {
    return NextResponse.json({ error: "'esperado' no coincide con lo que se borraría", ...resumen }, { status: 409 });
  }
  const { count: borradas, error: e2 } = await filtro(s.from("notificaciones").delete({ count: "exact" }));
  if (e2) return NextResponse.json({ error: e2.message, ...resumen }, { status: 500 });
  const { count: sinLeerDespues } = await s.from("notificaciones").select("id", { count: "exact", head: true }).eq("leida", false);
  return NextResponse.json({ ok: true, borradas, desde, entradaAntesDe, sin_leer_despues: sinLeerDespues ?? null });
}
