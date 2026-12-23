/**
 * SPDX-License-Identifier: Apache-2.0
 * COMPRAS & STOCK · Informes de Compras
 * -----------------------------------------------------------------------------
 * Importa los dos reportes de TANGO (Ranking por artículo y Ranking de
 * proveedores), guarda la serie mes a mes y permite:
 *   - Resumen del período (KPIs, top artículos, top proveedores, riesgo).
 *   - Evolución mensual del gasto y del precio unitario por artículo.
 *   - Cotizaciones del top de artículos por gasto: precio actual (automático =
 *     total/cantidad de Tango) vs cotizaciones de la competencia, con el ahorro
 *     potencial del mes.
 * Los códigos coinciden con stock_items.code (Maestro de Insumos), así que la
 * reconciliación es automática.
 */
import { useState, useEffect, useMemo, useCallback, type ReactNode } from 'react';
import { motion } from 'motion/react';
import {
  ShoppingCart, Upload, Loader2, TrendingUp, TrendingDown, AlertTriangle,
  Trash2, Plus, CheckCircle2, Package, Percent, Building2, DollarSign, RefreshCw, Receipt
} from 'lucide-react';
import {
  ResponsiveContainer, LineChart, Line, BarChart, Bar, XAxis, YAxis,
  CartesianGrid, Tooltip, Cell
} from 'recharts';
import * as XLSX from 'xlsx';
import { cn } from '../lib/utils';
import { supabase } from '../lib/supabase';
import { Branch } from '../types';

type Quote = { proveedor: string; precio: number; nota?: string };
type ArtRow = { code: string; description: string; cantidad: number; total: number; pct_participacion: number; pct_acumulado: number };
type ProvRow = { razon_social: string; total_neto: number; total: number; pct_participacion: number; pct_acumulado: number };
type CotizRow = { code: string; description: string; precio_actual: number; quotes: Quote[]; revisado_por: string };
type DetalleRow = { fecha: string; code: string | null; description: string | null; proveedor: string | null; cantidad: number; importe: number };

const BRAND = '#ED1C24';
const fmt = (n: number) => '$' + Math.round(n || 0).toLocaleString('es-AR');
const fmt2 = (n: number) => '$' + (n || 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const norm = (v: any) => String(v ?? '').trim();
const toNum = (v: any): number => {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v;
  const s = String(v).replace(/[^0-9.,-]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.');
  const n = parseFloat(s);
  return isNaN(n) ? 0 : n;
};

// Conceptos de gasto que NO son insumos: se excluyen de la pantalla de Ahorros.
const EXCLUIR_AHORRO = ['GASTOS DESCARTABLES', 'OTROS GASTOS', 'FLETES', 'CONSUMO DE PERSONAL'];
const esConceptoExcluido = (desc: string) => {
  const n = String(desc || '').trim().toUpperCase();
  return EXCLUIR_AHORRO.some(t => n.includes(t));
};
// Artículos "Pack..." (combos/bebidas): el encargado de compras no influye en su precio.
// Se muestran en un cuadro aparte (informativo), pero NO cuentan en el premio.
const esPack = (desc: string) => /^PACK(?![A-Z])/.test(String(desc || '').trim().toUpperCase());

// Mes 'YYYY-MM' -> etiqueta 'Ago 2026'
const MES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
const periodLabel = (p: string) => {
  const [y, m] = p.split('-');
  return `${MES[(parseInt(m, 10) || 1) - 1]} ${y}`;
};

export default function ComprasInformesView({ branches = [], isReadOnly = false }: { branches?: Branch[]; isReadOnly?: boolean }) {
  const [tab, setTab] = useState<'resumen' | 'ahorros' | 'evolucion' | 'diario' | 'anual' | 'cotizaciones' | 'importar'>('resumen');
  const [periods, setPeriods] = useState<string[]>([]);
  const [period, setPeriod] = useState<string>(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  });
  const [loading, setLoading] = useState(false);

  const [arts, setArts] = useState<ArtRow[]>([]);
  const [provs, setProvs] = useState<ProvRow[]>([]);
  const [cotiz, setCotiz] = useState<CotizRow[]>([]);
  // Mes en el que se CARGAN las cotizaciones (el mes en curso), independiente del período
  // de datos de Tango que arma el TOP (que suele ser el mes anterior ya cerrado).
  const [cotizPeriod, setCotizPeriod] = useState<string>(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; });
  const [detalle, setDetalle] = useState<DetalleRow[]>([]);
  const [stockCodes, setStockCodes] = useState<Set<string>>(new Set());
  const [stockNames, setStockNames] = useState<Map<string, string>>(new Map());

  // Serie completa (para evolución): total por período y precio unitario por código
  const [serie, setSerie] = useState<{ period: string; total: number; byCode: Record<string, { cantidad: number; total: number }> }[]>([]);
  const [serieDesc, setSerieDesc] = useState<Record<string, string>>({}); // código -> descripción (global, todos los meses)
  const [anualYear, setAnualYear] = useState<string>('');
  const [anualCode, setAnualCode] = useState<string>('');
  const [anualSearch, setAnualSearch] = useState('');
  // Pantalla "Ahorros": mes evaluado (vs el mes anterior con datos)
  const [ahorroMes, setAhorroMes] = useState<string>('');
  // Configuración fija del variable (persistida): % sobre ahorros + monto fijo por insumo mantenido
  const [ahorroCfg, setAhorroCfg] = useState<{ pct_ahorro: number; premio_mantenido: number }>({ pct_ahorro: 0, premio_mantenido: 0 });
  const [cfgDraft, setCfgDraft] = useState<{ pct: string; mant: string }>({ pct: '', mant: '' });
  const [cfgSaving, setCfgSaving] = useState(false);
  // Liquidaciones guardadas por mes (month -> snapshot)
  const [liquidaciones, setLiquidaciones] = useState<Record<string, any>>({});
  const [liqSaving, setLiqSaving] = useState(false);
  const [inflMap, setInflMap] = useState<Record<string, number>>({}); // mes 'YYYY-MM' -> % mensual (EERR)
  const [menuHist, setMenuHist] = useState<any[]>([]);                 // menu_price_history
  const [menuItems, setMenuItems] = useState<any[]>([]);               // menu_items (precio actual)
  const [selCodes, setSelCodes] = useState<Set<string> | null>(null);  // artículos elegidos en Evolución
  const [evoSearch, setEvoSearch] = useState('');
  const [showInflDetail, setShowInflDetail] = useState(false);
  const [ticketsByMonth, setTicketsByMonth] = useState<Record<string, number>>({}); // tickets/órdenes por mes (módulo Tickets/Órdenes)

  // ── Carga de períodos disponibles ──────────────────────────────────────────
  const loadPeriods = useCallback(async () => {
    // Paginar: Supabase devuelve máx. 1000 filas por consulta y con ~210 art/mes
    // se superan enseguida, lo que hacía desaparecer meses del selector.
    const all: any[] = [];
    const size = 1000; let pg = 0;
    while (pg < 500) {
      const { data } = await supabase.from('compras_articulos_import').select('period').range(pg * size, pg * size + size - 1);
      const rows = (data as any[]) || [];
      all.push(...rows);
      if (rows.length < size) break;
      pg++;
    }
    const uniq = Array.from(new Set(all.map(r => r.period))).sort().reverse();
    setPeriods(uniq);
    if (uniq.length && !uniq.includes(period)) setPeriod(uniq[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { loadPeriods(); }, [loadPeriods]);

  // Trae TODO el detalle del mes (puede superar 1000 filas → se pagina).
  const fetchAllDetalle = async (per: string): Promise<DetalleRow[]> => {
    const out: DetalleRow[] = []; const size = 1000;
    for (let pg = 0; pg < 100; pg++) {
      const { data } = await supabase.from('compras_detalle_import')
        .select('fecha, code, description, proveedor, cantidad, importe')
        .eq('period', per).range(pg * size, pg * size + size - 1);
      const rows = (data as any[]) || [];
      rows.forEach(r => out.push({ fecha: r.fecha, code: r.code, description: r.description, proveedor: r.proveedor, cantidad: Number(r.cantidad) || 0, importe: Number(r.importe) || 0 }));
      if (rows.length < size) break;
    }
    return out;
  };

  // ── Carga del período seleccionado ─────────────────────────────────────────
  const loadPeriod = useCallback(async () => {
    if (!period) return;
    setLoading(true);
    try {
      const [{ data: a }, { data: p }, { data: st }, detData] = await Promise.all([
        supabase.from('compras_articulos_import').select('*').eq('period', period).order('total', { ascending: false }),
        supabase.from('compras_proveedores_import').select('*').eq('period', period).order('total', { ascending: false }),
        supabase.from('stock_items').select('code, name'),
        fetchAllDetalle(period),
      ]);
      setArts((a as ArtRow[]) || []);
      setProvs((p as ProvRow[]) || []);
      setDetalle(detData);
      const codes = new Set<string>();
      const names = new Map<string, string>();
      (st as any[] || []).forEach(s => { const k = norm(s.code); if (k) { codes.add(k); names.set(k, s.name); } });
      setStockCodes(codes);
      setStockNames(names);
    } finally {
      setLoading(false);
    }
  }, [period]);

  useEffect(() => { loadPeriod(); }, [loadPeriod]);

  // Config del variable de Ahorros + liquidaciones guardadas (best-effort: si faltan las
  // tablas, no rompe el resto del informe; hay que correr compras_ahorros.sql).
  const loadAhorroCfg = useCallback(async () => {
    try {
      const { data } = await supabase.from('compras_ahorro_config').select('*').eq('id', 1).maybeSingle();
      if (data) {
        setAhorroCfg({ pct_ahorro: Number(data.pct_ahorro) || 0, premio_mantenido: Number(data.premio_mantenido) || 0 });
        setCfgDraft({ pct: String(data.pct_ahorro ?? ''), mant: String(data.premio_mantenido ?? '') });
      }
    } catch { /* tabla opcional */ }
  }, []);
  const loadLiquidaciones = useCallback(async () => {
    try {
      const { data } = await supabase.from('compras_ahorro_liquidacion').select('*');
      const m: Record<string, any> = {};
      (data as any[] || []).forEach(r => { m[r.month] = r; });
      setLiquidaciones(m);
    } catch { /* tabla opcional */ }
  }, []);
  useEffect(() => { loadAhorroCfg(); loadLiquidaciones(); }, [loadAhorroCfg, loadLiquidaciones]);

  const saveAhorroCfg = async () => {
    if (isReadOnly) return;
    setCfgSaving(true);
    const pct = parseFloat((cfgDraft.pct || '').replace(',', '.')) || 0;
    const mant = parseFloat((cfgDraft.mant || '').replace(',', '.')) || 0;
    const { error } = await supabase.from('compras_ahorro_config')
      .upsert({ id: 1, pct_ahorro: pct, premio_mantenido: mant, updated_at: new Date().toISOString() }, { onConflict: 'id' });
    if (!error) setAhorroCfg({ pct_ahorro: pct, premio_mantenido: mant });
    else alert('No se pudo guardar la configuración. ¿Corriste compras_ahorros.sql?\n\n' + error.message);
    setCfgSaving(false);
  };

  // Cotizaciones del MES DE COTIZACIÓN (independiente del período de datos del TOP).
  const loadCotiz = useCallback(async () => {
    if (!cotizPeriod) return;
    const { data: c } = await supabase.from('compras_cotizaciones').select('*').eq('period', cotizPeriod);
    setCotiz(((c as any[]) || []).map(r => ({ code: r.code, description: r.description, precio_actual: r.precio_actual, quotes: r.quotes || [], revisado_por: r.revisado_por || '' })));
    setDraft({});
  }, [cotizPeriod]);
  useEffect(() => { loadCotiz(); }, [loadCotiz]);

  // ── Serie histórica (evolución) ────────────────────────────────────────────
  const loadSerie = useCallback(async () => {
    // Paginar compras_articulos_import (puede superar 1000 filas con varios meses)
    const data: any[] = [];
    { const size = 1000; let pg = 0;
      while (pg < 500) {
        const { data: chunk } = await supabase.from('compras_articulos_import').select('period, code, description, cantidad, total').range(pg * size, pg * size + size - 1);
        const rows = (chunk as any[]) || [];
        data.push(...rows);
        if (rows.length < size) break;
        pg++;
      }
    }
    const [{ data: infl }, { data: mh }, { data: mi }] = await Promise.all([
      supabase.from('monthly_inflation').select('month, inflation_pct'),
      supabase.from('menu_price_history').select('menu_item_id, old_price, new_price, change_date'),
      supabase.from('menu_items').select('id, price, menu_type'),
    ]);
    const byPeriod: Record<string, { period: string; total: number; byCode: Record<string, { cantidad: number; total: number }> }> = {};
    const descG: Record<string, string> = {};
    (data as any[] || []).forEach(r => {
      const pr = r.period;
      if (!byPeriod[pr]) byPeriod[pr] = { period: pr, total: 0, byCode: {} };
      byPeriod[pr].total += toNum(r.total);
      byPeriod[pr].byCode[norm(r.code)] = { cantidad: toNum(r.cantidad), total: toNum(r.total) };
      if (r.description) descG[norm(r.code)] = r.description;
    });
    const seriePeriods = Object.keys(byPeriod).sort();
    setSerie(Object.values(byPeriod).sort((x, y) => x.period.localeCompare(y.period)));
    setSerieDesc(descG);
    const im: Record<string, number> = {};
    (infl as any[] || []).forEach(r => { im[r.month] = Number(r.inflation_pct) || 0; });
    setInflMap(im);
    setMenuHist((mh as any[]) || []);
    setMenuItems((mi as any[]) || []);

    // Tickets/órdenes por mes: EXACTAMENTE como el Dashboard de Socios → suma del campo "orders"
    // de sales_tickets, de TODAS las sucursales (sin filtrar por branch, así no se pierde ninguna).
    const tk: Record<string, number> = {};
    const size = 1000; let pg = 0;
    while (pg < 120) {
      const { data: tkr } = await supabase.from('sales_tickets').select('date, orders').range(pg * size, pg * size + size - 1);
      const rows = (tkr as any[]) || [];
      rows.forEach(t => {
        if (!t.date) return;
        const m = String(t.date).slice(0, 7);
        tk[m] = (tk[m] || 0) + (Number(t.orders) || 0);
      });
      if (rows.length < size) break;
      pg++;
    }
    setTicketsByMonth(tk);
  }, []);

  useEffect(() => { if (tab === 'evolucion' || tab === 'anual' || tab === 'ahorros') loadSerie(); }, [tab, loadSerie, periods]);

  // ── Reconciliación con el Maestro de Insumos ───────────────────────────────
  const recon = useMemo(() => {
    let linked = 0; const unmatched: ArtRow[] = [];
    arts.forEach(a => { if (stockCodes.has(norm(a.code))) linked++; else unmatched.push(a); });
    return { linked, unmatched };
  }, [arts, stockCodes]);

  // ── KPIs del período ───────────────────────────────────────────────────────
  const kpis = useMemo(() => {
    const totalGasto = arts.reduce((s, a) => s + toNum(a.total), 0);
    const nProv = provs.length;
    const top5prov = provs.slice(0, 5).reduce((s, p) => s + toNum(p.pct_participacion), 0);
    const top1prov = provs[0];
    return { totalGasto, nArt: arts.length, nProv, top5prov, top1prov };
  }, [arts, provs]);

  // ── IMPORTACIÓN ────────────────────────────────────────────────────────────
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const readSheet = (file: File): Promise<any[][]> => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const wb = XLSX.read(e.target?.result, { type: 'binary' });
        const ws = wb.Sheets[wb.SheetNames[0]];
        resolve(XLSX.utils.sheet_to_json(ws, { header: 1, raw: true }) as any[][]);
      } catch (err) { reject(err); }
    };
    reader.onerror = reject;
    reader.readAsBinaryString(file);
  });

  // Localiza la fila de encabezado buscando palabras clave, devuelve índices de columnas
  const findCols = (rows: any[][], want: Record<string, string[]>) => {
    for (let i = 0; i < Math.min(rows.length, 15); i++) {
      const row = (rows[i] || []).map(c => norm(c).toLowerCase());
      const idx: Record<string, number> = {};
      let hits = 0;
      for (const key in want) {
        const j = row.findIndex(c => want[key].some(w => c.includes(w)));
        if (j >= 0) { idx[key] = j; hits++; }
      }
      if (hits >= Math.ceil(Object.keys(want).length * 0.6)) return { headerRow: i, idx };
    }
    return null;
  };


  // Actualiza el precio_actual (=total/cantidad) de las cotizaciones ya cargadas
  const refreshCotizPrecios = async (per: string, parsedArts: any[]) => {
    const { data } = await supabase.from('compras_cotizaciones').select('id, code').eq('period', per);
    const rows = (data as any[]) || [];
    if (!rows.length) return;
    const byCode: Record<string, number> = {};
    parsedArts.forEach(a => { byCode[a.code] = a.cantidad > 0 ? a.total / a.cantidad : 0; });
    for (const r of rows) {
      const precio = byCode[norm(r.code)];
      if (precio != null) await supabase.from('compras_cotizaciones').update({ precio_actual: precio, updated_at: new Date().toISOString() }).eq('id', r.id);
    }
  };

  // ── DETALLE DE COMPRAS POR ARTÍCULO (Tango, transaccional) ──────────────────
  // Un solo archivo con Fecha · Proveedor · Cód. Artículo · Descripción · Cantidad · Importe.
  // Como trae la FECHA por línea, detecta el/los mes(es) solo y deriva el ranking por artículo
  // y por proveedor de cada mes (reemplaza lo cargado de esos meses).
  const importDetalle = async (file: File) => {
    if (isReadOnly) { alert('Tu rol es de SOLO LECTURA.'); return; }
    setBusy(true); setMsg(null);
    try {
      const rows = await readSheet(file);
      const found = findCols(rows, {
        fecha: ['fecha'],
        prov: ['nombre prov', 'razón social', 'razon social', 'proveedor'],
        code: ['artículo', 'articulo'],
        description: ['descrip'],
        cantidad: ['cantidad'],
        precioNeto: ['precio neto', 'precio unit', 'p. neto', 'p.neto', 'precio'],
        importe: ['importe', 'gravado'],
      });
      if (!found) throw new Error('No reconocí las columnas del "Detalle de Compras por Artículo". Esperaba: Fecha · Nombre Prov. · Cód. Artículo · Descripción · Cantidad · Precio Neto (o Importe).');
      const { headerRow, idx } = found;

      // Fecha de Excel (serial) o texto dd/mm/aaaa → 'YYYY-MM-DD'
      const ymd = (v: any): string | null => {
        if (typeof v === 'number' && isFinite(v)) {
          const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
          return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
        }
        const s = String(v ?? '').trim();
        let m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
        if (m) { let y = m[3]; if (y.length === 2) y = '20' + y; return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`; }
        m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
        return null;
      };

      type ArtAcc = { code: string; description: string; cantidad: number; total: number };
      type ProvAcc = { razon_social: string; total: number };
      type DetAcc = { fecha: string; code: string; description: string; proveedor: string; cantidad: number; importe: number };
      const artByMonth: Record<string, Record<string, ArtAcc>> = {};
      const provByMonth: Record<string, Record<string, ProvAcc>> = {};
      const detByMonth: Record<string, Record<string, DetAcc>> = {}; // detalle por (fecha|code|proveedor) para la vista día/semana
      let filas = 0;

      for (let i = headerRow + 1; i < rows.length; i++) {
        const r = rows[i]; if (!r) continue;
        const fecha = ymd(r[idx.fecha]); if (!fecha) continue;
        const period = fecha.slice(0, 7);
        const code = norm(r[idx.code]);
        const desc = norm(r[idx.description]);
        const cantidad = idx.cantidad != null ? toNum(r[idx.cantidad]) : 0;
        const precioNeto = idx.precioNeto != null ? toNum(r[idx.precioNeto]) : 0;
        const importeDirecto = idx.importe != null ? toNum(r[idx.importe]) : 0;
        // Importe REAL de la línea = Cantidad × Precio Neto (unitario). La columna
        // "Importe Gravado" solo trae la parte gravada de algunas filas (0 en las
        // exentas), así que no sirve como total; se usa solo de respaldo cuando no
        // hay precio unitario en la fila.
        const importe = (precioNeto > 0 && cantidad !== 0) ? cantidad * precioNeto : importeDirecto;
        const prov = idx.prov != null ? norm(r[idx.prov]) : '';
        if (!code && !prov) continue;
        filas++;
        if (code) {
          const am = (artByMonth[period] = artByMonth[period] || {});
          const a = (am[code] = am[code] || { code, description: desc, cantidad: 0, total: 0 });
          if (!a.description && desc) a.description = desc;
          a.cantidad += cantidad; a.total += importe;
        }
        if (prov) {
          const pm = (provByMonth[period] = provByMonth[period] || {});
          const p = (pm[prov] = pm[prov] || { razon_social: prov, total: 0 });
          p.total += importe;
        }
        // Detalle diario: una fila por (fecha, artículo, proveedor)
        const dm = (detByMonth[period] = detByMonth[period] || {});
        const dkey = `${fecha}|${code}|${prov}`;
        const dd = (dm[dkey] = dm[dkey] || { fecha, code, description: desc, proveedor: prov, cantidad: 0, importe: 0 });
        if (!dd.description && desc) dd.description = desc;
        dd.cantidad += cantidad; dd.importe += importe;
      }

      const meses = Array.from(new Set([...Object.keys(artByMonth), ...Object.keys(provByMonth)])).sort();
      if (meses.length === 0) throw new Error('No encontré filas con fecha e importe en el archivo.');
      if (!window.confirm(`El archivo tiene ${filas} líneas de compra en: ${meses.map(periodLabel).join(', ')}.\n\nSe genera el ranking por artículo y por proveedor de cada mes (reemplaza lo ya cargado de esos meses). ¿Confirmás?`)) { setBusy(false); return; }

      const CHUNK = 500;
      let totalArt = 0, totalProv = 0;
      for (const period of meses) {
        // Ranking por artículo
        const arts = Object.values(artByMonth[period] || {}).sort((a, b) => b.total - a.total);
        const sumArt = arts.reduce((s, a) => s + a.total, 0);
        let acc = 0;
        const artRows = arts.map(a => {
          const pct = sumArt > 0 ? (a.total / sumArt) * 100 : 0; acc += pct;
          return { period, code: a.code, description: a.description, cantidad: a.cantidad, total: a.total, pct_participacion: pct, pct_acumulado: acc };
        });
        await supabase.from('compras_articulos_import').delete().eq('period', period);
        for (let i = 0; i < artRows.length; i += CHUNK) {
          const { error } = await supabase.from('compras_articulos_import').insert(artRows.slice(i, i + CHUNK));
          if (error) throw error;
        }
        totalArt += artRows.length;

        // Ranking de proveedores
        const provs = Object.values(provByMonth[period] || {}).sort((a, b) => b.total - a.total);
        const sumProv = provs.reduce((s, p) => s + p.total, 0);
        let accP = 0;
        const provRows = provs.map(p => {
          const pct = sumProv > 0 ? (p.total / sumProv) * 100 : 0; accP += pct;
          return { period, razon_social: p.razon_social, total_neto: p.total, total: p.total, pct_participacion: pct, pct_acumulado: accP };
        });
        await supabase.from('compras_proveedores_import').delete().eq('period', period);
        for (let i = 0; i < provRows.length; i += CHUNK) {
          const { error } = await supabase.from('compras_proveedores_import').insert(provRows.slice(i, i + CHUNK));
          if (error) throw error;
        }
        totalProv += provRows.length;

        // Detalle diario (para la vista por día/semana)
        const detRows = Object.values(detByMonth[period] || {}).map(d => ({
          period, fecha: d.fecha, code: d.code || null, description: d.description || null,
          proveedor: d.proveedor || null, cantidad: d.cantidad, importe: d.importe,
        }));
        await supabase.from('compras_detalle_import').delete().eq('period', period);
        for (let i = 0; i < detRows.length; i += CHUNK) {
          const { error } = await supabase.from('compras_detalle_import').insert(detRows.slice(i, i + CHUNK));
          if (error) throw error;
        }

        await refreshCotizPrecios(period, artRows);
      }

      setMsg({ kind: 'ok', text: `Detalle importado: ${totalArt} artículo(s) y ${totalProv} proveedor(es) en ${meses.length} mes(es) (${meses.map(periodLabel).join(', ')}).` });
      await loadPeriods();
      setPeriod(meses[meses.length - 1]);
      await loadPeriod();
    } catch (e: any) {
      setMsg({ kind: 'err', text: 'Error al importar el detalle: ' + (e.message || e) });
    } finally {
      setBusy(false);
    }
  };

  const borrarPeriodo = async () => {
    if (isReadOnly) return;
    if (!window.confirm(`¿Borrar TODA la importación de ${periodLabel(period)} (artículos, proveedores y cotizaciones)?`)) return;
    setBusy(true);
    try {
      await Promise.all([
        supabase.from('compras_articulos_import').delete().eq('period', period),
        supabase.from('compras_proveedores_import').delete().eq('period', period),
        supabase.from('compras_cotizaciones').delete().eq('period', period),
        supabase.from('compras_detalle_import').delete().eq('period', period),
      ]);
      await loadPeriods();
      await loadPeriod();
      setMsg({ kind: 'ok', text: `Período ${periodLabel(period)} borrado.` });
    } finally { setBusy(false); }
  };

  // ── COTIZACIONES (top N por gasto) ─────────────────────────────────────────
  const [topN, setTopN] = useState(10);
  const artByCode = useMemo(() => {
    const m: Record<string, ArtRow> = {};
    arts.forEach(a => { m[norm(a.code)] = a; });
    return m;
  }, [arts]);

  // Top artículos por gasto que aún están vinculados a un insumo del maestro
  const topArts = useMemo(() => arts.slice(0, topN), [arts, topN]);

  const cotizByCode = useMemo(() => {
    const m: Record<string, CotizRow> = {};
    cotiz.forEach(c => { m[norm(c.code)] = c; });
    return m;
  }, [cotiz]);

  const cotizRows = useMemo(() => topArts.map(a => {
    const code = norm(a.code);
    const c = cotizByCode[code];
    const precioActual = a.cantidad > 0 ? a.total / a.cantidad : 0;
    const quotes: Quote[] = c?.quotes?.length ? c.quotes : [];
    const validos = quotes.filter(q => q.precio > 0);
    const mejor = validos.length ? Math.min(...validos.map(q => q.precio)) : null;
    const mejorProv = mejor != null ? (validos.find(q => q.precio === mejor)?.proveedor || '') : '';
    const ahorroUnit = mejor != null && mejor < precioActual ? precioActual - mejor : 0;
    const ahorroMes = ahorroUnit * a.cantidad;
    return { code, description: a.description, cantidad: a.cantidad, precioActual, quotes, mejor, mejorProv, ahorroUnit, ahorroMes, revisado_por: c?.revisado_por || '' };
  }), [topArts, cotizByCode]);

  const ahorroTotal = useMemo(() => cotizRows.reduce((s, r) => s + r.ahorroMes, 0), [cotizRows]);

  const [savingCode, setSavingCode] = useState<string | null>(null);
  const guardarCotiz = async (code: string, description: string, precioActual: number, quotes: Quote[], revisado_por: string) => {
    if (isReadOnly) return;
    setSavingCode(code);
    try {
      const clean = quotes.filter(q => norm(q.proveedor) || q.precio > 0 || norm(q.nota)).map(q => { const o: Quote = { proveedor: norm(q.proveedor), precio: toNum(q.precio) }; if (norm(q.nota)) o.nota = norm(q.nota); return o; });
      const { error } = await supabase.from('compras_cotizaciones').upsert({
        period: cotizPeriod, code, description, precio_actual: precioActual, quotes: clean, revisado_por: norm(revisado_por), updated_at: new Date().toISOString(),
      }, { onConflict: 'period,code' });
      if (error) throw error;
      // refresca en memoria
      setCotiz(prev => {
        const rest = prev.filter(c => norm(c.code) !== code);
        return [...rest, { code, description, precio_actual: precioActual, quotes: clean, revisado_por: norm(revisado_por) }];
      });
    } catch (e: any) {
      alert('Error al guardar cotización: ' + (e.message || e));
    } finally { setSavingCode(null); }
  };

  // Estado local editable de cada fila de cotización
  const [draft, setDraft] = useState<Record<string, { quotes: Quote[]; revisado_por: string }>>({});
  const getDraft = (code: string, base: CotizRow | undefined) => {
    if (draft[code]) return draft[code];
    return { quotes: base?.quotes?.length ? base.quotes : [{ proveedor: '', precio: 0, nota: '' }], revisado_por: base?.revisado_por || '' };
  };
  const setDraftFor = (code: string, val: { quotes: Quote[]; revisado_por: string }) => setDraft(d => ({ ...d, [code]: val }));

  const hasData = arts.length > 0 || provs.length > 0;

  // ── Datos de gráficas ──────────────────────────────────────────────────────
  const evoData = useMemo(() => serie.map(s => ({ name: periodLabel(s.period), Gasto: Math.round(s.total) })), [serie]);
  const topBar = useMemo(() => arts.slice(0, 12).map(a => ({ name: (a.description || a.code).slice(0, 16), Gasto: Math.round(toNum(a.total)) })), [arts]);

  // Descripción por código (de cualquier período), para etiquetar en Evolución
  const descByCode = useMemo(() => {
    const m: Record<string, string> = {};
    arts.forEach(a => { m[norm(a.code)] = a.description || a.code; });
    return m;
  }, [arts]);

  // Rango de análisis: primer y último período con datos
  const span = useMemo(() => {
    if (serie.length < 2) return null;
    return { first: serie[0].period, last: serie[serie.length - 1].period };
  }, [serie]);

  // Inflación de compras = aumento del PRECIO UNITARIO de cada insumo (primer vs último
  // mes con datos), PONDERADO por la CANTIDAD TOTAL comprada en todo el rango. La cantidad
  // se valoriza a precio base (constante) para poder sumar insumos con distinta unidad
  // (kg, unidades, bandejas). Es puro precio: si baja el volumen de un mes, no lo afecta.
  const comprasInfl = useMemo(() => {
    if (!span) return null;
    const first = serie[0].byCode, last = serie[serie.length - 1].byCode;
    // Cantidad total comprada por código en todo el rango cargado
    const qtyTotal: Record<string, number> = {};
    serie.forEach(s => { for (const c in s.byCode) qtyTotal[c] = (qtyTotal[c] || 0) + s.byCode[c].cantidad; });
    let wsum = 0; const items: { infl: number; w: number }[] = [];
    for (const code in first) {
      const A = first[code], B = last[code];
      if (!B || A.cantidad <= 0 || B.cantidad <= 0) continue;
      const puA = A.total / A.cantidad, puB = B.total / B.cantidad;
      if (puA <= 0) continue;
      const w = puA * (qtyTotal[code] || 0); // cantidad total, valuada a precio base
      if (w <= 0) continue;
      wsum += w;
      items.push({ infl: puB / puA - 1, w });
    }
    if (wsum <= 0) return null;
    return items.reduce((s, it) => s + (it.w / wsum) * it.infl, 0) * 100;
  }, [serie, span]);

  // Detalle mes a mes de la inflación oficial dentro del rango (para el modal de verificación)
  const eerrDetail = useMemo(() => {
    if (!span) return [] as { month: string; pct: number | null }[];
    const rows: { month: string; pct: number | null }[] = [];
    let [y, m] = span.first.split('-').map(Number);
    while (true) {
      const key = `${y}-${String(m).padStart(2, '0')}`;
      rows.push({ month: key, pct: inflMap[key] != null ? inflMap[key] : null });
      if (key === span.last) break;
      m++; if (m > 12) { m = 1; y++; }
      if (y > 3000) break;
    }
    return rows;
  }, [span, inflMap]);

  // Inflación oficial acumulada del rango INCLUSIVE (igual criterio que Lista de Precios / EERR)
  const eerrInfl = useMemo(() => {
    if (!eerrDetail.length) return null;
    let f = 1; let any = false;
    eerrDetail.forEach(r => { if (r.pct != null) any = true; f *= (1 + (r.pct || 0) / 100); });
    return any ? (f - 1) * 100 : null;
  }, [eerrDetail]);

  // Aumento PROMEDIO de la Carta Salón: precio actual vs primer precio registrado por
  // producto (mismo criterio que el módulo Lista de Precios, que mostraba +20.1%).
  const cartaInfl = useMemo(() => {
    if (!menuItems.length) return null;
    const baseByItem: Record<string, number> = {};
    [...menuHist].sort((a, b) => String(a.change_date).localeCompare(String(b.change_date)))
      .forEach(h => { if (h.menu_item_id && baseByItem[h.menu_item_id] == null) baseByItem[h.menu_item_id] = Number(h.new_price); });
    const withBase = menuItems.filter(mi => mi.menu_type === 'salon' && baseByItem[mi.id] > 0);
    if (!withBase.length) return null;
    const sum = withBase.reduce((s, mi) => s + ((Number(mi.price) - baseByItem[mi.id]) / baseByItem[mi.id]) * 100, 0);
    return sum / withBase.length;
  }, [menuHist, menuItems]);

  // Variación nominal del gasto total (primer vs último período)
  const gastoVar = useMemo(() => {
    if (!span) return null;
    const a = serie[0].total, b = serie[serie.length - 1].total;
    return a > 0 ? (b / a - 1) * 100 : null;
  }, [serie, span]);

  // Variación REAL del gasto total: deflacta el gasto del último mes al poder adquisitivo
  // del primer mes usando la inflación acumulada del período. Aísla el efecto precios.
  const gastoVarReal = useMemo(() => {
    if (!span || eerrInfl == null) return null;
    const a = serie[0].total, b = serie[serie.length - 1].total;
    if (a <= 0) return null;
    const bReal = b / (1 + eerrInfl / 100);
    return (bReal / a - 1) * 100;
  }, [serie, span, eerrInfl]);

  // Compras vs Ventas: gasto, tickets (comandas) y compras por ticket por mes
  const comprasVsVentas = useMemo(() => {
    const rows = serie.map(s => {
      const tickets = ticketsByMonth[s.period] != null ? ticketsByMonth[s.period] : null;
      const cpt = tickets && tickets > 0 ? s.total / tickets : null;
      return { period: s.period, gasto: s.total, tickets, cpt };
    });
    const hayTickets = rows.some(r => r.tickets != null && r.tickets > 0);
    if (!span || !hayTickets) return { rows, hayTickets, ticketsVar: null as number | null, cptVarNom: null as number | null, cptVarReal: null as number | null };
    const f = rows[0], l = rows[rows.length - 1];
    const ticketsVar = f.tickets && l.tickets && f.tickets > 0 ? (l.tickets / f.tickets - 1) * 100 : null;
    const cptVarNom = f.cpt && l.cpt && f.cpt > 0 ? (l.cpt / f.cpt - 1) * 100 : null;
    const cptVarReal = (cptVarNom != null && eerrInfl != null && l.cpt && f.cpt)
      ? ((l.cpt / (1 + eerrInfl / 100)) / f.cpt - 1) * 100 : null;
    return { rows, hayTickets, ticketsVar, cptVarNom, cptVarReal };
  }, [serie, ticketsByMonth, span, eerrInfl]);

  // Selección de artículos a mostrar en la tabla (default: top 8 por gasto del período actual)
  const defaultSel = useMemo(() => new Set<string>(arts.slice(0, 8).map(a => norm(a.code))), [arts]);
  const effSel: Set<string> = selCodes ?? defaultSel;
  const toggleCode = (code: string) => {
    const next = new Set(effSel);
    if (next.has(code)) next.delete(code); else next.add(code);
    setSelCodes(next);
  };
  const setTopSel = (n: number) => setSelCodes(new Set(arts.slice(0, n).map(a => norm(a.code))));

  // Filas de la tabla de evolución (artículos seleccionados), con impacto $ sobre el gasto
  const precioEvo = useMemo(() => {
    const rows = Array.from(effSel).map(code => {
      const puntos = serie.map(s => {
        const d = s.byCode[code];
        return d && d.cantidad > 0 ? Math.round(d.total / d.cantidad) : null;
      });
      const L = serie[serie.length - 1]?.byCode[code];
      const first = puntos.find(v => v != null) ?? null;
      const last = [...puntos].reverse().find(v => v != null) ?? null;
      const varPct = first != null && last != null && first > 0 ? ((last - first) / first) * 100 : null;
      // Variación del mes actual (último con datos) vs el mes con datos inmediatamente anterior.
      const idxConDato = puntos.map((v, i) => (v != null ? i : -1)).filter(i => i >= 0);
      const prevV = idxConDato.length >= 2 ? puntos[idxConDato[idxConDato.length - 2]] : null;
      const varMes = (last != null && prevV != null && prevV > 0) ? ((last - prevV) / prevV) * 100 : null;
      // Impacto $/mes = (precio último − precio del mes anterior con datos) × cantidad del último mes.
      // Mide en pesos cuánto pesa la variación del ÚLTIMO mes (no la del año) sobre el gasto real.
      const impacto = (L && L.cantidad > 0 && last != null && prevV != null)
        ? (last - prevV) * L.cantidad : null;
      return { code, desc: descByCode[code] || code, puntos, last, varPct, varMes, impacto };
    });
    // Ordena por impacto absoluto descendente (los que más mueven el gasto, arriba)
    return rows.sort((a, b) => Math.abs(b.impacto ?? 0) - Math.abs(a.impacto ?? 0));
  }, [effSel, serie, descByCode]);

  const impactoTotal = useMemo(() => precioEvo.reduce((s, r) => s + (r.impacto ?? 0), 0), [precioEvo]);

  // ── PANTALLA "AHORROS" ───────────────────────────────────────────────────────
  // Clasifica cada insumo (con datos en el mes evaluado y en el mes con datos anterior)
  // según la variación del precio unitario (PPP), con umbral ±1%:
  //   · BAJÓ    (var ≤ −1%)  → ahorro = (precio mes anterior − precio mes evaluado) × cantidad
  //   · MANTUVO (−1% a +1%)  → el proveedor no aumentó: premio fijo por insumo
  //   · AUMENTÓ (var ≥ +1%)  → no suma
  const ahorroData = useMemo(() => {
    if (serie.length < 2) return null;
    const evalIdx = ahorroMes ? serie.findIndex(s => s.period === ahorroMes) : serie.length - 1;
    const idx = evalIdx < 0 ? serie.length - 1 : evalIdx;
    const empty = { evalPeriod: serie[idx]?.period ?? null, prevPeriod: null, rows: [], mantenidos: [], aumentos: [], bebidas: [], totalAhorro: 0, totalAumento: 0, nBajaron: 0, nMantuvieron: 0, nAumentaron: 0, nEvaluados: 0, bebBajaron: 0, bebMantuvieron: 0, bebAumentaron: 0 };
    if (idx <= 0) return empty;
    const cur = serie[idx];
    const prev = serie[idx - 1];
    const rows: Array<{ code: string; desc: string; puPrev: number; puCur: number; varPct: number; cantidad: number; ahorro: number }> = [];
    const mantenidos: Array<{ code: string; desc: string; puPrev: number; puCur: number; varPct: number; cantidad: number }> = [];
    // Insumos que aumentaron (var ≥ +1%): sobrecosto = (precio actual − anterior) × cantidad.
    const aumentos: Array<{ code: string; desc: string; puPrev: number; puCur: number; varPct: number; cantidad: number; sobrecosto: number }> = [];
    // Bebidas/packs: informativo (clase = bajo | mantuvo | subio), NO cuentan en el premio.
    const bebidas: Array<{ code: string; desc: string; puPrev: number; puCur: number; varPct: number; cantidad: number; clase: 'bajo' | 'mantuvo' | 'subio' }> = [];
    let nBajaron = 0, nMantuvieron = 0, nAumentaron = 0, nEvaluados = 0;
    let bebBajaron = 0, bebMantuvieron = 0, bebAumentaron = 0;
    Object.keys(cur.byCode).forEach(code => {
      const desc = serieDesc[code] || code;
      // Excluir conceptos que no son insumos (gastos descartables, otros gastos, fletes)
      if (esConceptoExcluido(desc)) return;
      const c = cur.byCode[code];
      const p = prev.byCode[code];
      // Requiere compras (unidades) en el mes evaluado Y en el mes anterior: sin cantidad
      // no hay precio unitario que comparar, así que no se considera.
      if (!c || !p || c.cantidad <= 0 || p.cantidad <= 0) return;
      const puCur = c.total / c.cantidad;
      const puPrev = p.total / p.cantidad;
      if (puPrev <= 0) return;
      const varPct = ((puCur - puPrev) / puPrev) * 100;
      // Packs/bebidas: a un cuadro aparte, sin contar en el premio ni en los contadores principales.
      if (esPack(desc)) {
        const clase: 'bajo' | 'mantuvo' | 'subio' = varPct <= -1 ? 'bajo' : varPct < 1 ? 'mantuvo' : 'subio';
        if (clase === 'bajo') bebBajaron++; else if (clase === 'mantuvo') bebMantuvieron++; else bebAumentaron++;
        bebidas.push({ code, desc, puPrev, puCur, varPct, cantidad: c.cantidad, clase });
        return;
      }
      nEvaluados++;
      if (varPct <= -1) {
        nBajaron++;
        rows.push({ code, desc: serieDesc[code] || code, puPrev, puCur, varPct, cantidad: c.cantidad, ahorro: (puPrev - puCur) * c.cantidad });
      } else if (varPct < 1) {
        nMantuvieron++;
        mantenidos.push({ code, desc: serieDesc[code] || code, puPrev, puCur, varPct, cantidad: c.cantidad });
      } else {
        nAumentaron++;
        aumentos.push({ code, desc: serieDesc[code] || code, puPrev, puCur, varPct, cantidad: c.cantidad, sobrecosto: (puCur - puPrev) * c.cantidad });
      }
    });
    rows.sort((a, b) => b.ahorro - a.ahorro);
    mantenidos.sort((a, b) => a.desc.localeCompare(b.desc));
    aumentos.sort((a, b) => b.sobrecosto - a.sobrecosto);
    bebidas.sort((a, b) => a.desc.localeCompare(b.desc));
    return { evalPeriod: cur.period, prevPeriod: prev.period, rows, mantenidos, aumentos, bebidas, totalAhorro: rows.reduce((s, r) => s + r.ahorro, 0), totalAumento: aumentos.reduce((s, r) => s + r.sobrecosto, 0), nBajaron, nMantuvieron, nAumentaron, nEvaluados, bebBajaron, bebMantuvieron, bebAumentaron };
  }, [serie, serieDesc, ahorroMes]);

  // ── VISTA ANUAL POR INSUMO ──────────────────────────────────────────────────
  // Años con datos (de los períodos cargados)
  const aniosDisponibles = useMemo(() => {
    const set = new Set<string>();
    serie.forEach(s => set.add(s.period.slice(0, 4)));
    return Array.from(set).sort().reverse();
  }, [serie]);
  const anualYearEff = anualYear || aniosDisponibles[0] || String(new Date().getFullYear());

  // Lista de insumos para elegir (código + descripción), de todos los meses
  const insumosLista = useMemo(() => {
    return Object.keys(serieDesc)
      .map(code => ({ code, desc: serieDesc[code] || code }))
      .sort((a, b) => a.desc.localeCompare(b.desc));
  }, [serieDesc]);

  // Filas del año para el insumo elegido: 12 meses con cantidad, precio unit., gasto y variación
  const anualRows = useMemo(() => {
    if (!anualCode) return [] as { mes: string; cantidad: number | null; pu: number | null; total: number | null; varPct: number | null }[];
    const rows: { mes: string; cantidad: number | null; pu: number | null; total: number | null; varPct: number | null }[] = [];
    let prevPu: number | null = null;
    for (let m = 1; m <= 12; m++) {
      const period = `${anualYearEff}-${String(m).padStart(2, '0')}`;
      const s = serie.find(x => x.period === period);
      const d = s ? s.byCode[anualCode] : undefined;
      const cantidad = d ? d.cantidad : null;
      const total = d ? d.total : null;
      const pu = d && d.cantidad > 0 ? d.total / d.cantidad : null;
      const varPct = (pu != null && prevPu != null && prevPu > 0) ? ((pu - prevPu) / prevPu) * 100 : null;
      rows.push({ mes: period, cantidad, pu, total, varPct });
      if (pu != null) prevPu = pu;
    }
    return rows;
  }, [anualCode, anualYearEff, serie]);

  const anualTotals = useMemo(() => {
    const conDatos = anualRows.filter(r => r.total != null);
    const qty = conDatos.reduce((a, r) => a + (r.cantidad || 0), 0);
    const tot = conDatos.reduce((a, r) => a + (r.total || 0), 0);
    const primeros = anualRows.filter(r => r.pu != null);
    const puIni = primeros.length ? primeros[0].pu! : null;
    const puFin = primeros.length ? primeros[primeros.length - 1].pu! : null;
    const varAnual = (puIni != null && puFin != null && puIni > 0) ? ((puFin - puIni) / puIni) * 100 : null;
    return { qty, tot, varAnual, puIni, puFin };
  }, [anualRows]);

  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="space-y-6">
      {/* Encabezado */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-xl font-black uppercase tracking-tight text-text-main flex items-center gap-2">
            <ShoppingCart className="text-brand-500" size={22} /> Informes de Compras
          </h1>
          <p className="text-[11px] text-text-dim font-bold uppercase tracking-wider">Compras &amp; Stock · datos de TANGO</p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-black uppercase text-text-dim">Período</span>
          <select value={period} onChange={e => setPeriod(e.target.value)}
            className="bg-bg-sidebar border border-border-dim rounded-md px-3 py-2 text-[11px] font-bold text-text-main">
            {periods.length === 0 && <option value={period}>{periodLabel(period)}</option>}
            {periods.map(p => <option key={p} value={p}>{periodLabel(p)}</option>)}
          </select>
        </div>
      </div>

      {/* Pestañas */}
      <div className="flex gap-1 p-1 bg-bg-sidebar border border-border-dim rounded-lg w-fit shadow-sm flex-wrap">
        {([['resumen', 'Resumen'], ['ahorros', 'Ahorros'], ['evolucion', 'Evolución'], ['diario', 'Por día/semana'], ['anual', 'Anual por insumo'], ['cotizaciones', 'Cotizaciones (Top)'], ['importar', 'Importar']] as const).map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)}
            className={cn('px-4 py-2 rounded-md text-[10px] font-black uppercase tracking-widest transition-all',
              tab === k ? 'bg-brand-500 text-black shadow' : 'text-text-dim hover:text-text-main')}>{l}</button>
        ))}
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-20"><Loader2 className="animate-spin text-brand-500" size={32} /></div>
      ) : (
        <>
          {/* ───────────────── RESUMEN ───────────────── */}
          {tab === 'resumen' && (
            !hasData ? (
              <EmptyState onImport={() => setTab('importar')} />
            ) : (
              <div className="space-y-6">
                {/* KPIs */}
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                  <Kpi icon={<DollarSign size={16} />} label="Gasto total del mes" value={fmt(kpis.totalGasto)} sub={`${kpis.nArt} artículos`} />
                  <Kpi icon={<Building2 size={16} />} label="Proveedores" value={String(kpis.nProv)} sub={kpis.top1prov ? `Top: ${kpis.top1prov.razon_social}` : ''} />
                  <Kpi icon={<Percent size={16} />} label="Concentración top 5 prov." value={`${kpis.top5prov.toFixed(1)}%`} sub="del gasto total" warn={kpis.top5prov > 60} />
                  <Kpi icon={<CheckCircle2 size={16} />} label="Vinculados al maestro" value={`${recon.linked}/${arts.length}`} sub={`${recon.unmatched.length} sin insumo`} warn={recon.unmatched.length > 0} />
                </div>

                {/* Top artículos */}
                <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm">
                  <h3 className="text-xs font-black uppercase text-brand-500 tracking-wider mb-4">Top artículos por gasto · {periodLabel(period)}</h3>
                  <div className="h-64 -ml-2">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={topBar} layout="vertical" margin={{ left: 8, right: 16 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-dim)" horizontal={false} />
                        <XAxis type="number" tick={{ fontSize: 9 }} tickFormatter={(v) => '$' + (v / 1000).toFixed(0) + 'k'} />
                        <YAxis type="category" dataKey="name" tick={{ fontSize: 9 }} width={110} />
                        <Tooltip formatter={(v: any) => fmt(v)} />
                        <Bar dataKey="Gasto" radius={[0, 4, 4, 0]}>
                          {topBar.map((_, i) => <Cell key={i} fill={i < topN ? BRAND : '#f59e0b'} />)}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </div>

                {/* Top proveedores + riesgo */}
                <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm overflow-hidden">
                  <h3 className="text-xs font-black uppercase text-brand-500 tracking-wider mb-1">Proveedores por gasto</h3>
                  <p className="text-[9px] text-text-dim font-bold uppercase mb-4">% de participación y acumulado</p>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left">
                      <thead>
                        <tr className="text-[9px] font-black uppercase tracking-wider text-text-dim border-b border-border-dim">
                          <th className="px-3 py-2">#</th><th className="px-3 py-2">Proveedor</th>
                          <th className="px-3 py-2 text-right">Total</th><th className="px-3 py-2 text-right">% Part.</th><th className="px-3 py-2 text-right">% Acum.</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border-dim">
                        {provs.slice(0, 15).map((p, i) => (
                          <tr key={p.razon_social} className="text-[11px] font-medium hover:bg-bg-accent/30">
                            <td className="px-3 py-2 text-text-dim font-mono">{i + 1}</td>
                            <td className="px-3 py-2 font-bold uppercase text-text-main">{p.razon_social}</td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums">{fmt(toNum(p.total))}</td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums">{toNum(p.pct_participacion).toFixed(1)}%</td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums text-text-dim">{toNum(p.pct_acumulado).toFixed(1)}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {recon.unmatched.length > 0 && (
                  <div className="bg-amber-500/10 border border-amber-500/30 rounded-xl p-4">
                    <div className="flex items-center gap-2 mb-2 text-amber-600"><AlertTriangle size={15} /><span className="text-[11px] font-black uppercase">{recon.unmatched.length} artículo(s) sin insumo en el maestro</span></div>
                    <p className="text-[10px] text-text-dim mb-2">Suelen ser conceptos de gasto (no insumos) o artículos nuevos. Códigos: {recon.unmatched.slice(0, 12).map(u => u.code).join(', ')}{recon.unmatched.length > 12 ? '…' : ''}</p>
                  </div>
                )}
              </div>
            )
          )}

          {/* ───────────────── AHORROS (vs mes anterior) ───────────────── */}
          {tab === 'ahorros' && (
            serie.length < 2 ? <EmptyState onImport={() => setTab('importar')} /> : (() => {
              const d = ahorroData!;
              const premioAhorros = d.totalAhorro * (ahorroCfg.pct_ahorro / 100);
              const premioMantenidos = d.nMantuvieron * ahorroCfg.premio_mantenido;
              const variableTotal = premioAhorros + premioMantenidos;
              const totalMaestro = stockCodes.size;
              const yaLiq = d.evalPeriod ? liquidaciones[d.evalPeriod] : null;
              const cfgDirty = (parseFloat((cfgDraft.pct || '').replace(',', '.')) || 0) !== ahorroCfg.pct_ahorro
                || (parseFloat((cfgDraft.mant || '').replace(',', '.')) || 0) !== ahorroCfg.premio_mantenido;
              const liquidar = async () => {
                if (isReadOnly || !d.evalPeriod) return;
                setLiqSaving(true);
                const payload = {
                  month: d.evalPeriod, prev_month: d.prevPeriod,
                  total_ahorro: d.totalAhorro,
                  insumos_bajaron: d.nBajaron, insumos_mantuvieron: d.nMantuvieron, insumos_aumentaron: d.nAumentaron,
                  insumos_total: totalMaestro,
                  pct_ahorro: ahorroCfg.pct_ahorro, premio_mantenido_unit: ahorroCfg.premio_mantenido,
                  premio_ahorros: premioAhorros, premio_mantenidos: premioMantenidos, variable_total: variableTotal,
                  liquidado_at: new Date().toISOString(),
                };
                const { error } = await supabase.from('compras_ahorro_liquidacion').upsert(payload, { onConflict: 'month' });
                if (!error) { setLiquidaciones(prev => ({ ...prev, [d.evalPeriod!]: payload })); alert('Liquidación guardada para ' + periodLabel(d.evalPeriod!)); }
                else alert('No se pudo guardar la liquidación. ¿Corriste compras_ahorros.sql?\n\n' + error.message);
                setLiqSaving(false);
              };
              return (
                <div className="space-y-6">
                  {/* Encabezado + selector de mes */}
                  <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm">
                    <div className="flex items-center justify-between flex-wrap gap-3">
                      <div>
                        <h3 className="text-xs font-black uppercase text-brand-500 tracking-wider flex items-center gap-2">
                          <TrendingDown size={15} /> Ahorros del mes · respecto al mes anterior
                        </h3>
                        <p className="text-[10px] text-text-dim font-bold uppercase mt-1">
                          Variable del encargado de compras · {d.evalPeriod ? periodLabel(d.evalPeriod) : '—'}
                          {d.prevPeriod ? ` vs ${periodLabel(d.prevPeriod)}` : ''}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] font-black uppercase text-text-dim">Mes evaluado</span>
                        <select
                          value={d.evalPeriod || ''}
                          onChange={e => setAhorroMes(e.target.value)}
                          className="bg-bg-accent border border-border-dim rounded-md px-3 py-2 text-[11px] font-bold text-text-main">
                          {serie.slice(1).map(s => <option key={s.period} value={s.period}>{periodLabel(s.period)}</option>)}
                        </select>
                      </div>
                    </div>
                  </div>

                  {/* Conteo de insumos del mes */}
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                    <div className="bg-bg-sidebar border border-border-dim rounded-xl p-4 text-center">
                      <p className="text-[9px] font-black uppercase tracking-widest text-text-dim">Insumos en el maestro</p>
                      <p className="text-2xl font-black text-text-main mt-1 font-mono tabular-nums">{totalMaestro}</p>
                      <p className="text-[8px] text-text-dim font-bold uppercase mt-1">{d.nEvaluados} con compras este mes y el anterior</p>
                    </div>
                    <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-xl p-4 text-center">
                      <p className="text-[9px] font-black uppercase tracking-widest text-emerald-600">Bajaron de precio</p>
                      <p className="text-2xl font-black text-emerald-600 mt-1 font-mono tabular-nums">{d.nBajaron}</p>
                      <p className="text-[8px] text-text-dim font-bold uppercase mt-1">var. ≤ −1%</p>
                    </div>
                    <div className="bg-sky-500/10 border border-sky-500/30 rounded-xl p-4 text-center">
                      <p className="text-[9px] font-black uppercase tracking-widest text-sky-600">Mantuvieron precio</p>
                      <p className="text-2xl font-black text-sky-600 mt-1 font-mono tabular-nums">{d.nMantuvieron}</p>
                      <p className="text-[8px] text-text-dim font-bold uppercase mt-1">entre −1% y +1%</p>
                    </div>
                    <div className="bg-red-500/10 border border-red-500/30 rounded-xl p-4 text-center">
                      <p className="text-[9px] font-black uppercase tracking-widest text-red-500">Aumentaron</p>
                      <p className="text-2xl font-black text-red-500 mt-1 font-mono tabular-nums">{d.nAumentaron}</p>
                      <p className="text-[8px] text-text-dim font-bold uppercase mt-1">var. ≥ +1%</p>
                    </div>
                  </div>

                  {/* Configuración fija del variable */}
                  <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm">
                    <h4 className="text-[11px] font-black uppercase text-text-main tracking-wider mb-3">Configuración del variable (fija)</h4>
                    <div className="flex flex-wrap items-end gap-5">
                      <div>
                        <label className="text-[9px] font-black uppercase tracking-widest text-text-dim block mb-1">% sobre ahorros</label>
                        <div className="flex items-center gap-2">
                          <input type="number" step="0.1" inputMode="decimal" disabled={isReadOnly}
                            value={cfgDraft.pct} onChange={e => setCfgDraft(p => ({ ...p, pct: e.target.value }))}
                            placeholder="ej: 10"
                            className="w-24 bg-bg-accent border border-border-dim rounded-md px-3 py-2 text-sm font-bold text-text-main font-mono outline-none focus:border-brand-500 disabled:opacity-60" />
                          <span className="text-base font-black text-text-dim">%</span>
                        </div>
                      </div>
                      <div>
                        <label className="text-[9px] font-black uppercase tracking-widest text-text-dim block mb-1">$ por insumo mantenido</label>
                        <div className="flex items-center gap-2">
                          <span className="text-base font-black text-text-dim">$</span>
                          <input type="number" step="1" inputMode="decimal" disabled={isReadOnly}
                            value={cfgDraft.mant} onChange={e => setCfgDraft(p => ({ ...p, mant: e.target.value }))}
                            placeholder="ej: 500"
                            className="w-28 bg-bg-accent border border-border-dim rounded-md px-3 py-2 text-sm font-bold text-text-main font-mono outline-none focus:border-brand-500 disabled:opacity-60" />
                        </div>
                      </div>
                      {!isReadOnly && (
                        <button onClick={saveAhorroCfg} disabled={cfgSaving || !cfgDirty}
                          className={cn('px-4 py-2 rounded-md text-[10px] font-black uppercase tracking-widest transition-all',
                            cfgDirty ? 'bg-brand-500 text-black hover:bg-brand-600' : 'bg-bg-accent text-text-dim')}>
                          {cfgSaving ? 'Guardando…' : cfgDirty ? 'Guardar config.' : 'Guardado'}
                        </button>
                      )}
                    </div>
                    <p className="text-[8px] text-text-dim font-bold uppercase mt-3 opacity-70">
                      Estos valores quedan fijos para todos los meses. El % se aplica al ahorro total (insumos que bajaron). El monto fijo se paga por cada insumo que mantuvo su precio (el proveedor no aumentó).
                    </p>
                  </div>

                  {/* Cálculo del variable + liquidación */}
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-xl p-5">
                      <p className="text-[9px] font-black uppercase tracking-widest text-emerald-600">Premio por ahorros</p>
                      <p className="text-xl font-black text-emerald-600 mt-1 font-mono tabular-nums">{fmt(premioAhorros)}</p>
                      <p className="text-[8px] text-text-dim font-bold uppercase mt-1">{ahorroCfg.pct_ahorro}% de {fmt(d.totalAhorro)}</p>
                    </div>
                    <div className="bg-sky-500/10 border border-sky-500/30 rounded-xl p-5">
                      <p className="text-[9px] font-black uppercase tracking-widest text-sky-600">Premio por mantenidos</p>
                      <p className="text-xl font-black text-sky-600 mt-1 font-mono tabular-nums">{fmt(premioMantenidos)}</p>
                      <p className="text-[8px] text-text-dim font-bold uppercase mt-1">{d.nMantuvieron} × {fmt(ahorroCfg.premio_mantenido)}</p>
                    </div>
                    <div className="bg-brand-500/10 border border-brand-500/30 rounded-xl p-5 flex flex-col">
                      <p className="text-[9px] font-black uppercase tracking-widest text-brand-500">Variable total a pagar</p>
                      <p className="text-2xl font-black text-brand-500 mt-1 font-mono tabular-nums">{fmt(variableTotal)}</p>
                      {!isReadOnly && (
                        <button onClick={liquidar} disabled={liqSaving}
                          className="mt-2 bg-brand-500 text-black px-4 py-2 rounded-md text-[10px] font-black uppercase tracking-widest hover:bg-brand-600 transition-all disabled:opacity-60">
                          {liqSaving ? 'Guardando…' : yaLiq ? 'Actualizar liquidación' : 'Liquidar este mes'}
                        </button>
                      )}
                      {yaLiq && (
                        <p className="text-[8px] text-text-dim font-bold uppercase mt-2">
                          Liquidado: {fmt(Number(yaLiq.variable_total) || 0)}
                          {yaLiq.liquidado_at ? ` · ${new Date(yaLiq.liquidado_at).toLocaleDateString('es-AR')}` : ''}
                          {Math.round(Number(yaLiq.variable_total) || 0) !== Math.round(variableTotal) ? ' · difiere del actual' : ''}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Tabla de ahorros por insumo */}
                  <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm">
                    <h4 className="text-[11px] font-black uppercase text-emerald-600 tracking-wider mb-3">Insumos que bajaron de precio</h4>
                    {d.rows.length === 0 ? (
                      <div className="py-8 text-center text-text-dim text-[11px] font-black uppercase">
                        Ningún insumo bajó de precio este mes respecto al anterior.
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left">
                          <thead>
                            <tr className="text-[9px] font-black uppercase tracking-wider text-text-dim border-b border-border-dim">
                              <th className="px-3 py-2">#</th>
                              <th className="px-3 py-2">Artículo</th>
                              <th className="px-3 py-2 text-right">Precio {d.prevPeriod ? periodLabel(d.prevPeriod) : 'ant.'}</th>
                              <th className="px-3 py-2 text-right">Precio {d.evalPeriod ? periodLabel(d.evalPeriod) : 'eval.'}</th>
                              <th className="px-3 py-2 text-right">Var. %</th>
                              <th className="px-3 py-2 text-right">Cantidad</th>
                              <th className="px-3 py-2 text-right">Ahorro $</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border-dim">
                            {d.rows.map((r, i) => (
                              <tr key={r.code} className="text-[11px] font-medium hover:bg-bg-accent/30">
                                <td className="px-3 py-2 text-text-dim font-mono">{i + 1}</td>
                                <td className="px-3 py-2 font-bold uppercase text-text-main">{r.desc}</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums text-text-dim">{fmt2(r.puPrev)}</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums">{fmt2(r.puCur)}</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums text-emerald-600">{r.varPct.toFixed(1)}%</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums text-text-dim">{r.cantidad.toLocaleString('es-AR', { maximumFractionDigits: 2 })}</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums font-black text-emerald-600">{fmt(r.ahorro)}</td>
                              </tr>
                            ))}
                          </tbody>
                          <tfoot>
                            <tr className="bg-emerald-500/10 border-t-2 border-emerald-500/40 text-[12px]">
                              <td className="px-3 py-2.5 font-black uppercase text-emerald-600" colSpan={6}>Ahorro total del mes</td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums font-black text-emerald-600">{fmt(d.totalAhorro)}</td>
                            </tr>
                          </tfoot>
                        </table>
                      </div>
                    )}
                  </div>

                  {/* Tabla de insumos que mantuvieron el precio */}
                  <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm">
                    <h4 className="text-[11px] font-black uppercase text-sky-600 tracking-wider mb-3">Insumos que mantuvieron su precio (sin aumento)</h4>
                    {d.mantenidos.length === 0 ? (
                      <div className="py-8 text-center text-text-dim text-[11px] font-black uppercase">
                        Ningún insumo quedó dentro del rango de ±1% este mes.
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left">
                          <thead>
                            <tr className="text-[9px] font-black uppercase tracking-wider text-text-dim border-b border-border-dim">
                              <th className="px-3 py-2">#</th>
                              <th className="px-3 py-2">Artículo</th>
                              <th className="px-3 py-2 text-right">Precio {d.prevPeriod ? periodLabel(d.prevPeriod) : 'ant.'}</th>
                              <th className="px-3 py-2 text-right">Precio {d.evalPeriod ? periodLabel(d.evalPeriod) : 'eval.'}</th>
                              <th className="px-3 py-2 text-right">Var. %</th>
                              <th className="px-3 py-2 text-right">Premio $</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border-dim">
                            {d.mantenidos.map((r, i) => (
                              <tr key={r.code} className="text-[11px] font-medium hover:bg-bg-accent/30">
                                <td className="px-3 py-2 text-text-dim font-mono">{i + 1}</td>
                                <td className="px-3 py-2 font-bold uppercase text-text-main">{r.desc}</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums text-text-dim">{fmt2(r.puPrev)}</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums">{fmt2(r.puCur)}</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums text-sky-600">{r.varPct > 0 ? '+' : ''}{r.varPct.toFixed(1)}%</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums font-black text-sky-600">{fmt(ahorroCfg.premio_mantenido)}</td>
                              </tr>
                            ))}
                          </tbody>
                          <tfoot>
                            <tr className="bg-sky-500/10 border-t-2 border-sky-500/40 text-[12px]">
                              <td className="px-3 py-2.5 font-black uppercase text-sky-600" colSpan={5}>Premio total por mantenidos</td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums font-black text-sky-600">{fmt(premioMantenidos)}</td>
                            </tr>
                          </tfoot>
                        </table>
                      </div>
                    )}
                    <p className="text-[8px] text-text-dim font-bold uppercase mt-3 opacity-70">
                      Ahorro por insumo = (precio mes anterior − precio mes evaluado) × cantidad del mes evaluado. "Mantuvo" = la variación quedó entre −1% y +1% (el proveedor no aumentó). El precio es el PPP (total ÷ cantidad). Sólo entran insumos con compras (unidades) en ambos meses. Se excluyen conceptos que no son insumos: gastos descartables, otros gastos, fletes y consumo de personal. Los artículos "Pack…" (bebidas/combos) se muestran aparte y NO cuentan en el premio.
                    </p>
                  </div>

                  {/* Tabla de insumos que aumentaron de precio (sobrecosto del mes) */}
                  <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm">
                    <h4 className="text-[11px] font-black uppercase text-red-600 tracking-wider mb-3">Insumos que aumentaron de precio</h4>
                    {d.aumentos.length === 0 ? (
                      <div className="py-8 text-center text-text-dim text-[11px] font-black uppercase">
                        Ningún insumo aumentó de precio este mes respecto al anterior.
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left">
                          <thead>
                            <tr className="text-[9px] font-black uppercase tracking-wider text-text-dim border-b border-border-dim">
                              <th className="px-3 py-2">#</th>
                              <th className="px-3 py-2">Artículo</th>
                              <th className="px-3 py-2 text-right">Precio {d.prevPeriod ? periodLabel(d.prevPeriod) : 'ant.'}</th>
                              <th className="px-3 py-2 text-right">Precio {d.evalPeriod ? periodLabel(d.evalPeriod) : 'eval.'}</th>
                              <th className="px-3 py-2 text-right">Var. %</th>
                              <th className="px-3 py-2 text-right">Cantidad</th>
                              <th className="px-3 py-2 text-right">Sobrecosto $</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border-dim">
                            {d.aumentos.map((r, i) => (
                              <tr key={r.code} className="text-[11px] font-medium hover:bg-bg-accent/30">
                                <td className="px-3 py-2 text-text-dim font-mono">{i + 1}</td>
                                <td className="px-3 py-2 font-bold uppercase text-text-main">{r.desc}</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums text-text-dim">{fmt2(r.puPrev)}</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums">{fmt2(r.puCur)}</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums text-red-600">+{r.varPct.toFixed(1)}%</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums text-text-dim">{r.cantidad.toLocaleString('es-AR', { maximumFractionDigits: 2 })}</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums font-black text-red-600">{fmt(r.sobrecosto)}</td>
                              </tr>
                            ))}
                          </tbody>
                          <tfoot>
                            <tr className="bg-red-500/10 border-t-2 border-red-500/40 text-[12px]">
                              <td className="px-3 py-2.5 font-black uppercase text-red-600" colSpan={6}>Aumento de costo del mes</td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums font-black text-red-600">{fmt(d.totalAumento)}</td>
                            </tr>
                          </tfoot>
                        </table>
                      </div>
                    )}
                    {/* Balance neto: ahorro − aumento */}
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mt-4">
                      <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-xl p-3 text-center">
                        <p className="text-[9px] font-black uppercase tracking-widest text-emerald-600">Ahorro del mes</p>
                        <p className="text-lg font-black text-emerald-600 mt-1 font-mono tabular-nums">{fmt(d.totalAhorro)}</p>
                      </div>
                      <div className="bg-red-500/10 border border-red-500/30 rounded-xl p-3 text-center">
                        <p className="text-[9px] font-black uppercase tracking-widest text-red-600">Aumento de costo del mes</p>
                        <p className="text-lg font-black text-red-600 mt-1 font-mono tabular-nums">{fmt(d.totalAumento)}</p>
                      </div>
                      {(() => {
                        const neto = d.totalAhorro - d.totalAumento;
                        const pos = neto >= 0;
                        return (
                          <div className={cn('rounded-xl p-3 text-center border', pos ? 'bg-emerald-500/10 border-emerald-500/30' : 'bg-red-500/10 border-red-500/30')}>
                            <p className={cn('text-[9px] font-black uppercase tracking-widest', pos ? 'text-emerald-600' : 'text-red-600')}>Balance neto (ahorro − aumento)</p>
                            <p className={cn('text-lg font-black mt-1 font-mono tabular-nums', pos ? 'text-emerald-600' : 'text-red-600')}>{pos ? '' : '−'}{fmt(Math.abs(neto))}</p>
                          </div>
                        );
                      })()}
                    </div>
                    <p className="text-[8px] text-text-dim font-bold uppercase mt-3 opacity-70">
                      Sobrecosto por insumo = (precio mes evaluado − precio mes anterior) × cantidad del mes evaluado. Mismas reglas que el ahorro (PPP, compras en ambos meses, sin conceptos no-insumo ni packs). El balance neto compara el ahorro logrado contra el sobrecosto por aumentos; es informativo y no afecta el variable a pagar.
                    </p>
                  </div>

                  {/* Cuadro informativo: Bebidas / Packs (no cuentan en el premio) */}
                  <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm">
                    <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
                      <h4 className="text-[11px] font-black uppercase text-amber-600 tracking-wider flex items-center gap-2">
                        <Package size={14} /> Bebidas / Packs · solo informativo
                      </h4>
                      <span className="text-[9px] font-black uppercase text-text-dim bg-bg-accent border border-border-dim rounded-full px-2.5 py-1">
                        No cuentan en el premio
                      </span>
                    </div>
                    {d.bebidas.length === 0 ? (
                      <div className="py-8 text-center text-text-dim text-[11px] font-black uppercase">
                        No hay artículos "Pack…" con compras en ambos meses.
                      </div>
                    ) : (
                      <>
                        <div className="flex flex-wrap gap-3 mb-4">
                          <span className="text-[10px] font-black uppercase text-emerald-600 bg-emerald-500/10 border border-emerald-500/30 rounded-lg px-3 py-1.5">Bajaron: {d.bebBajaron}</span>
                          <span className="text-[10px] font-black uppercase text-sky-600 bg-sky-500/10 border border-sky-500/30 rounded-lg px-3 py-1.5">Mantuvieron: {d.bebMantuvieron}</span>
                          <span className="text-[10px] font-black uppercase text-red-600 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-1.5">Aumentaron: {d.bebAumentaron}</span>
                        </div>
                        <div className="overflow-x-auto">
                          <table className="w-full text-left">
                            <thead>
                              <tr className="text-[9px] font-black uppercase tracking-wider text-text-dim border-b border-border-dim">
                                <th className="px-3 py-2">#</th>
                                <th className="px-3 py-2">Artículo</th>
                                <th className="px-3 py-2 text-right">Precio {d.prevPeriod ? periodLabel(d.prevPeriod) : 'ant.'}</th>
                                <th className="px-3 py-2 text-right">Precio {d.evalPeriod ? periodLabel(d.evalPeriod) : 'eval.'}</th>
                                <th className="px-3 py-2 text-right">Var. %</th>
                                <th className="px-3 py-2 text-right">Cantidad</th>
                                <th className="px-3 py-2 text-center">Estado</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-border-dim">
                              {d.bebidas.map((r, i) => {
                                const col = r.clase === 'bajo' ? 'text-emerald-600' : r.clase === 'subio' ? 'text-red-600' : 'text-sky-600';
                                const etq = r.clase === 'bajo' ? 'BAJÓ' : r.clase === 'subio' ? 'AUMENTÓ' : 'MANTUVO';
                                return (
                                  <tr key={r.code} className="text-[11px] font-medium hover:bg-bg-accent/30">
                                    <td className="px-3 py-2 text-text-dim font-mono">{i + 1}</td>
                                    <td className="px-3 py-2 font-bold uppercase text-text-main">{r.desc}</td>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums text-text-dim">{fmt2(r.puPrev)}</td>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums">{fmt2(r.puCur)}</td>
                                    <td className={cn('px-3 py-2 text-right font-mono tabular-nums', col)}>{r.varPct > 0 ? '+' : ''}{r.varPct.toFixed(1)}%</td>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums text-text-dim">{r.cantidad.toLocaleString('es-AR', { maximumFractionDigits: 2 })}</td>
                                    <td className={cn('px-3 py-2 text-center font-black text-[10px] uppercase', col)}>{etq}</td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      </>
                    )}
                    <p className="text-[8px] text-text-dim font-bold uppercase mt-3 opacity-70">
                      Artículos "Pack…" (bebidas/combos). El encargado de compras no influye en su precio, así que se listan solo para tener el dato y no se incluyen en el premio.
                    </p>
                  </div>
                </div>
              );
            })()
          )}

          {/* ───────────────── EVOLUCIÓN ───────────────── */}
          {tab === 'evolucion' && (
            serie.length === 0 ? <EmptyState onImport={() => setTab('importar')} /> : (
              <div className="space-y-6">
                {/* KPIs comparativos del rango cargado */}
                {span ? (
                  <>
                    <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
                      <Kpi icon={<TrendingUp size={16} />} label="Inflación de compras" value={comprasInfl != null ? `${comprasInfl > 0 ? '+' : ''}${comprasInfl.toFixed(1)}%` : '—'} sub="precio unit. · pond. x cantidad" warn={comprasInfl != null && eerrInfl != null && comprasInfl > eerrInfl} />
                      <Kpi icon={<Percent size={16} />} label="Inflación oficial (EERR)" value={eerrInfl != null ? `${eerrInfl > 0 ? '+' : ''}${eerrInfl.toFixed(1)}%` : '— sin carga'} sub="acumulada · ver detalle" onClick={() => setShowInflDetail(true)} />
                      <Kpi icon={<DollarSign size={16} />} label="Aumento de carta" value={cartaInfl != null ? `${cartaInfl > 0 ? '+' : ''}${cartaInfl.toFixed(1)}%` : '— sin datos'} sub="Carta Salón · vs precio inicial" />
                      <Kpi icon={<ShoppingCart size={16} />} label="Gasto total nominal" value={gastoVar != null ? `${gastoVar > 0 ? '+' : ''}${gastoVar.toFixed(1)}%` : '—'} sub="primer vs último mes" />
                      <Kpi icon={<TrendingDown size={16} />} label="Gasto total real" value={gastoVarReal != null ? `${gastoVarReal > 0 ? '+' : ''}${gastoVarReal.toFixed(1)}%` : '— sin inflación'} sub="deflactado por inflación" warn={gastoVarReal != null && gastoVarReal > 0} />
                    </div>
                    {/* Veredicto */}
                    {comprasInfl != null && (
                      <div className={cn('rounded-xl px-4 py-3 border text-[11px] font-bold flex items-start gap-2',
                        (eerrInfl != null && comprasInfl > eerrInfl) || (cartaInfl != null && comprasInfl > cartaInfl)
                          ? 'bg-amber-500/10 border-amber-500/30 text-amber-600' : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-600')}>
                        <AlertTriangle size={15} className="mt-0.5 shrink-0" />
                        <span>
                          {periodLabel(span.first)} → {periodLabel(span.last)}: el precio de nuestros insumos subió <b>{comprasInfl.toFixed(1)}%</b> (ponderado por cantidad)
                          {eerrInfl != null && <> vs inflación oficial <b>{eerrInfl.toFixed(1)}%</b> ({comprasInfl > eerrInfl ? `compramos ${(comprasInfl - eerrInfl).toFixed(1)} pts por encima` : `${(eerrInfl - comprasInfl).toFixed(1)} pts por debajo`})</>}
                          {cartaInfl != null && <> · carta subió <b>{cartaInfl.toFixed(1)}%</b> ({comprasInfl > cartaInfl ? 'el costo sube más rápido que el precio de venta — presiona el margen' : 'la carta acompaña el costo'})</>}.
                        </span>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="rounded-xl px-4 py-3 border border-border-dim bg-bg-sidebar text-[11px] text-text-dim font-bold">Cargá al menos 2 meses para ver inflación y comparativas.</div>
                )}

                {/* Compras vs Ventas: ¿la caída del gasto se explica por menos ventas? */}
                {comprasVsVentas.hayTickets ? (
                  <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm overflow-hidden">
                    <h3 className="text-xs font-black uppercase text-brand-500 tracking-wider mb-1">Compras vs Ventas · ¿la caída se justifica?</h3>
                    <p className="text-[9px] text-text-dim font-bold uppercase mb-4">Tickets del módulo Tickets/Órdenes (consolidado) · compras por ticket</p>
                    <div className="grid grid-cols-2 md:grid-cols-3 gap-4 mb-4">
                      <Kpi icon={<Receipt size={16} />} label="Tickets (comandas)" value={comprasVsVentas.ticketsVar != null ? `${comprasVsVentas.ticketsVar > 0 ? '+' : ''}${comprasVsVentas.ticketsVar.toFixed(1)}%` : '—'} sub="variación primer vs último" />
                      <Kpi icon={<ShoppingCart size={16} />} label="Compras / ticket (nominal)" value={comprasVsVentas.cptVarNom != null ? `${comprasVsVentas.cptVarNom > 0 ? '+' : ''}${comprasVsVentas.cptVarNom.toFixed(1)}%` : '—'} sub="gasto ÷ tickets" />
                      <Kpi icon={<TrendingDown size={16} />} label="Compras / ticket (real)" value={comprasVsVentas.cptVarReal != null ? `${comprasVsVentas.cptVarReal > 0 ? '+' : ''}${comprasVsVentas.cptVarReal.toFixed(1)}%` : '— sin inflación'} sub="deflactado por inflación" warn={comprasVsVentas.cptVarReal != null && comprasVsVentas.cptVarReal > 0} />
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left">
                        <thead>
                          <tr className="text-[9px] font-black uppercase tracking-wider text-text-dim border-b border-border-dim">
                            <th className="px-3 py-2">Mes</th>
                            <th className="px-3 py-2 text-right">Gasto compras</th>
                            <th className="px-3 py-2 text-right">Tickets</th>
                            <th className="px-3 py-2 text-right">Compras / ticket</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border-dim">
                          {comprasVsVentas.rows.map(r => (
                            <tr key={r.period} className="text-[11px] font-medium hover:bg-bg-accent/30">
                              <td className="px-3 py-2 font-bold uppercase text-text-main">{periodLabel(r.period)}</td>
                              <td className="px-3 py-2 text-right font-mono tabular-nums">{fmt(r.gasto)}</td>
                              <td className="px-3 py-2 text-right font-mono tabular-nums">{r.tickets != null ? Math.round(r.tickets).toLocaleString('es-AR') : <span className="text-amber-500">sin datos</span>}</td>
                              <td className="px-3 py-2 text-right font-mono font-bold tabular-nums">{r.cpt != null ? fmt(r.cpt) : <span className="text-text-dim">—</span>}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {/* Veredicto compras vs ventas */}
                    {gastoVar != null && comprasVsVentas.ticketsVar != null && (
                      <div className="mt-4 rounded-lg px-4 py-3 border border-border-dim bg-bg-accent/40 text-[11px] font-bold text-text-main flex items-start gap-2">
                        <AlertTriangle size={15} className="mt-0.5 shrink-0 text-brand-500" />
                        <span>
                          El gasto {gastoVar < 0 ? 'cayó' : 'subió'} <b>{Math.abs(gastoVar).toFixed(1)}%</b> nominal y los tickets {comprasVsVentas.ticketsVar < 0 ? 'cayeron' : 'subieron'} <b>{Math.abs(comprasVsVentas.ticketsVar).toFixed(1)}%</b>.{' '}
                          {comprasVsVentas.cptVarReal != null ? (
                            comprasVsVentas.cptVarReal < -3
                              ? <>La compra por ticket bajó <b>{Math.abs(comprasVsVentas.cptVarReal).toFixed(1)}%</b> en términos reales: gastás menos por venta (mejor eficiencia de compra o menor stock; revisar que no falte mercadería).</>
                              : comprasVsVentas.cptVarReal > 3
                                ? <>La compra por ticket subió <b>{comprasVsVentas.cptVarReal.toFixed(1)}%</b> real: gastás más por cada venta (control de precios o desperdicio).</>
                                : <>La compra por ticket quedó estable en términos reales: la variación del gasto se explica casi toda por el cambio en la cantidad de ventas.</>
                          ) : <>Cargá la inflación para ver la compra por ticket en términos reales.</>}
                        </span>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="rounded-xl px-4 py-3 border border-border-dim bg-bg-sidebar text-[11px] text-text-dim font-bold">Compras vs Ventas: no encontré tickets cargados en el módulo Tickets/Órdenes para este rango.</div>
                )}

                <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm">
                  <h3 className="text-xs font-black uppercase text-brand-500 tracking-wider mb-4">Gasto total de compras · mes a mes</h3>
                  <div className="h-64">
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart data={evoData} margin={{ left: 4, right: 16, top: 8 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-dim)" />
                        <XAxis dataKey="name" tick={{ fontSize: 10 }} />
                        <YAxis tick={{ fontSize: 9 }} tickFormatter={(v) => '$' + (v / 1000).toFixed(0) + 'k'} />
                        <Tooltip formatter={(v: any) => fmt(v)} />
                        <Line type="monotone" dataKey="Gasto" stroke={BRAND} strokeWidth={2.5} dot={{ r: 3 }} />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                </div>

                <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm overflow-hidden">
                  <div className="flex items-center justify-between flex-wrap gap-3 mb-1">
                    <h3 className="text-xs font-black uppercase text-brand-500 tracking-wider">Precio unitario por artículo · evolución</h3>
                    <div className="flex items-center gap-1">
                      <span className="text-[9px] font-black uppercase text-text-dim mr-1">Elegir top</span>
                      {[8, 15, 25, 50].map(n => (
                        <button key={n} onClick={() => setTopSel(n)} className="px-2 py-1 rounded text-[9px] font-black uppercase bg-bg-accent border border-border-dim text-text-dim hover:text-brand-500 hover:border-brand-500">{n}</button>
                      ))}
                    </div>
                  </div>
                  <p className="text-[9px] text-text-dim font-bold uppercase mb-3">PPP (precio promedio ponderado) = total ÷ cantidad de cada mes · {effSel.size} artículo(s) · ordenado por impacto en el gasto</p>

                  {/* Selector de artículos */}
                  <details className="mb-4 group">
                    <summary className="cursor-pointer text-[10px] font-black uppercase text-brand-500 select-none flex items-center gap-1">
                      <Package size={13} /> Elegir artículos a analizar ({effSel.size})
                    </summary>
                    <div className="mt-3 border border-border-dim rounded-lg p-3 bg-bg-accent/40">
                      <input value={evoSearch} onChange={e => setEvoSearch(e.target.value)} placeholder="Buscar artículo…"
                        className="w-full bg-bg-sidebar border border-border-dim rounded-md px-3 py-2 text-[11px] font-bold mb-3" />
                      <div className="max-h-60 overflow-y-auto grid grid-cols-1 md:grid-cols-2 gap-x-4 gap-y-1">
                        {arts.filter(a => { const q = evoSearch.trim().toLowerCase(); return !q || (a.description || '').toLowerCase().includes(q) || norm(a.code).includes(q); }).map(a => {
                          const code = norm(a.code); const on = effSel.has(code);
                          return (
                            <label key={code} className="flex items-center gap-2 py-1 cursor-pointer text-[11px]">
                              <input type="checkbox" checked={on} onChange={() => toggleCode(code)} className="accent-brand-500" />
                              <span className={cn('font-bold uppercase truncate', on ? 'text-text-main' : 'text-text-dim')}>{a.description || code}</span>
                              <span className="ml-auto text-[9px] font-mono text-text-dim shrink-0">{fmt(toNum(a.total))}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  </details>

                  <div className="overflow-x-auto">
                    <table className="w-full text-left">
                      <thead>
                        <tr className="text-[9px] font-black uppercase tracking-wider text-text-dim border-b border-border-dim">
                          <th className="px-3 py-2">Artículo</th>
                          {serie.map(s => <th key={s.period} className="px-3 py-2 text-right">{periodLabel(s.period)}</th>)}
                          <th className="px-3 py-2 text-right">Var. mes</th>
                          <th className="px-3 py-2 text-right">Var. total</th>
                          <th className="px-3 py-2 text-right">Impacto $/mes</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border-dim">
                        {precioEvo.map(row => (
                          <tr key={row.code} className="text-[11px] font-medium hover:bg-bg-accent/30">
                            <td className="px-3 py-2 font-bold uppercase text-text-main">{row.desc}</td>
                            {row.puntos.map((v, i) => <td key={i} className="px-3 py-2 text-right font-mono tabular-nums">{v != null ? fmt(v) : <span className="text-text-dim">—</span>}</td>)}
                            <td className="px-3 py-2 text-right font-mono font-bold tabular-nums">
                              {row.varMes != null ? (
                                <span className={row.varMes > 0 ? 'text-red-500' : 'text-emerald-500'}>{row.varMes > 0 ? '+' : ''}{row.varMes.toFixed(1)}%</span>
                              ) : <span className="text-text-dim">—</span>}
                            </td>
                            <td className="px-3 py-2 text-right font-mono font-bold tabular-nums">
                              {row.varPct != null ? (
                                <span className={row.varPct > 0 ? 'text-red-500' : 'text-emerald-500'}>{row.varPct > 0 ? '+' : ''}{row.varPct.toFixed(1)}%</span>
                              ) : <span className="text-text-dim">—</span>}
                            </td>
                            <td className="px-3 py-2 text-right font-mono font-bold tabular-nums">
                              {row.impacto != null ? (
                                <span className={row.impacto > 0 ? 'text-red-500' : 'text-emerald-500'}>{row.impacto > 0 ? '+' : ''}{fmt(row.impacto)}</span>
                              ) : <span className="text-text-dim">—</span>}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr className="text-[11px] font-black border-t-2 border-border-dim">
                          <td className="px-3 py-2.5 uppercase text-brand-500" colSpan={serie.length + 3}>Impacto total sobre el gasto (seleccionados)</td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums"><span className={impactoTotal > 0 ? 'text-red-500' : 'text-emerald-500'}>{impactoTotal > 0 ? '+' : ''}{fmt(impactoTotal)}</span></td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                  <p className="text-[8px] text-text-dim font-bold uppercase mt-3 opacity-70">El precio de cada mes es el <b className="text-text-main">PPP (precio promedio ponderado)</b> = total ÷ cantidad. Var. mes = último mes con datos vs el mes con datos anterior. Var. total = último vs primer mes con datos (contra enero, no contra el mes anterior). Impacto $/mes = (precio último − precio del mes anterior) × cantidad del último mes: cuánto pesa en pesos la variación del último mes sobre el gasto real. Rojo = encarece / cuesta más.</p>
                </div>
              </div>
            )
          )}

          {/* ───────────────── ANUAL POR INSUMO ───────────────── */}
          {tab === 'anual' && (
            serie.length === 0 ? <EmptyState onImport={() => setTab('importar')} /> : (
              <div className="space-y-5">
                {/* Selección: año + insumo */}
                <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm">
                  <div className="flex flex-wrap items-end gap-4">
                    <div>
                      <label className="text-[9px] font-black uppercase text-text-dim tracking-widest block mb-1">Año</label>
                      <select value={anualYearEff} onChange={e => setAnualYear(e.target.value)}
                        className="bg-bg-accent border border-border-dim rounded-md px-3 py-2 text-[12px] font-bold text-text-main">
                        {aniosDisponibles.map(y => <option key={y} value={y}>{y}</option>)}
                      </select>
                    </div>
                    <div className="flex-1 min-w-[240px]">
                      <label className="text-[9px] font-black uppercase text-text-dim tracking-widest block mb-1">Insumo</label>
                      <input value={anualSearch} onChange={e => setAnualSearch(e.target.value)} placeholder="Buscar insumo por nombre o código…"
                        className="w-full bg-bg-accent border border-border-dim rounded-md px-3 py-2 text-[11px] font-bold" />
                      {anualSearch.trim() && (
                        <div className="mt-1 max-h-52 overflow-y-auto border border-border-dim rounded-md divide-y divide-border-dim/50 bg-bg-sidebar">
                          {(() => {
                            const q = anualSearch.trim().toLowerCase();
                            const res = insumosLista.filter(i => i.desc.toLowerCase().includes(q) || i.code.includes(anualSearch.trim())).slice(0, 40);
                            if (!res.length) return <div className="px-3 py-2 text-[10px] text-text-dim italic">Sin coincidencias.</div>;
                            return res.map(i => (
                              <button key={i.code} onClick={() => { setAnualCode(i.code); setAnualSearch(''); }}
                                className="w-full text-left px-3 py-2 hover:bg-brand-500/10 flex items-center justify-between gap-2">
                                <span className="text-[11px] font-bold uppercase text-text-main">{i.desc}</span>
                                <span className="text-[9px] font-mono text-text-dim shrink-0">{i.code}</span>
                              </button>
                            ));
                          })()}
                        </div>
                      )}
                      {anualCode && !anualSearch.trim() && (
                        <div className="mt-1 text-[11px] font-black uppercase text-brand-500">{serieDesc[anualCode] || anualCode} <span className="text-text-dim font-mono">· {anualCode}</span></div>
                      )}
                    </div>
                  </div>
                </div>

                {!anualCode ? (
                  <div className="rounded-xl px-4 py-8 border border-border-dim bg-bg-sidebar text-center text-[12px] text-text-dim font-bold">Elegí un insumo para ver su evolución mes a mes del {anualYearEff}.</div>
                ) : (
                  <>
                    {/* Resumen del año */}
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                      <Kpi icon={<Package size={16} />} label="Cantidad total" value={Math.round(anualTotals.qty).toLocaleString('es-AR')} sub={`${anualYearEff}`} />
                      <Kpi icon={<DollarSign size={16} />} label="Gasto total del año" value={fmt(anualTotals.tot)} sub="suma de meses" />
                      <Kpi icon={<TrendingUp size={16} />} label="Precio unit. (últ. mes)" value={anualTotals.puFin != null ? fmt2(anualTotals.puFin) : '—'} sub={anualTotals.puIni != null ? `desde ${fmt2(anualTotals.puIni)}` : ''} />
                      <Kpi icon={<Percent size={16} />} label="Variación de precio (año)" value={anualTotals.varAnual != null ? `${anualTotals.varAnual > 0 ? '+' : ''}${anualTotals.varAnual.toFixed(1)}%` : '—'} sub="primer vs último mes" warn={anualTotals.varAnual != null && anualTotals.varAnual > 0} />
                    </div>

                    {/* Tabla mes a mes */}
                    <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm overflow-hidden">
                      <h3 className="text-xs font-black uppercase text-brand-500 tracking-wider mb-4">{serieDesc[anualCode] || anualCode} · {anualYearEff}</h3>
                      <div className="overflow-x-auto">
                        <table className="w-full text-left">
                          <thead>
                            <tr className="text-[9px] font-black uppercase tracking-wider text-text-dim border-b border-border-dim">
                              <th className="px-3 py-2">Mes</th>
                              <th className="px-3 py-2 text-right">Cantidad</th>
                              <th className="px-3 py-2 text-right">Precio unitario</th>
                              <th className="px-3 py-2 text-right">Gasto total</th>
                              <th className="px-3 py-2 text-right">Var. precio</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border-dim">
                            {anualRows.map(r => (
                              <tr key={r.mes} className={cn("text-[11px] font-medium hover:bg-bg-accent/30", r.total == null && "opacity-40")}>
                                <td className="px-3 py-2 font-bold uppercase text-text-main">{periodLabel(r.mes)}</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums">{r.cantidad != null ? r.cantidad.toLocaleString('es-AR') : '—'}</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums">{r.pu != null ? fmt2(r.pu) : '—'}</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums">{r.total != null ? fmt(r.total) : '—'}</td>
                                <td className="px-3 py-2 text-right font-mono font-bold tabular-nums">
                                  {r.varPct != null ? <span className={r.varPct > 0 ? 'text-red-500' : r.varPct < 0 ? 'text-emerald-500' : 'text-text-dim'}>{r.varPct > 0 ? '+' : ''}{r.varPct.toFixed(1)}%</span> : <span className="text-text-dim">—</span>}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                          <tfoot>
                            <tr className="text-[11px] font-black border-t-2 border-border-dim">
                              <td className="px-3 py-2.5 uppercase text-brand-500">Total {anualYearEff}</td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums">{Math.round(anualTotals.qty).toLocaleString('es-AR')}</td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums text-text-dim">—</td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums">{fmt(anualTotals.tot)}</td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums">{anualTotals.varAnual != null ? <span className={anualTotals.varAnual > 0 ? 'text-red-500' : 'text-emerald-500'}>{anualTotals.varAnual > 0 ? '+' : ''}{anualTotals.varAnual.toFixed(1)}%</span> : '—'}</td>
                            </tr>
                          </tfoot>
                        </table>
                      </div>
                      <p className="text-[8px] text-text-dim font-bold uppercase mt-3 opacity-70">Precio unitario = gasto ÷ cantidad de cada mes. Var. precio = vs el mes anterior con datos. Los meses sin compras aparecen atenuados.</p>
                    </div>

                    {/* Gráfico de precio unitario */}
                    <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm">
                      <h3 className="text-xs font-black uppercase text-brand-500 tracking-wider mb-4">Precio unitario · mes a mes</h3>
                      <div className="h-56">
                        <ResponsiveContainer width="100%" height="100%">
                          <LineChart data={anualRows.map(r => ({ name: periodLabel(r.mes).split(' ')[0], Precio: r.pu != null ? Math.round(r.pu) : null }))} margin={{ left: 4, right: 16, top: 8 }}>
                            <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-dim)" />
                            <XAxis dataKey="name" tick={{ fontSize: 9 }} />
                            <YAxis tick={{ fontSize: 9 }} tickFormatter={(v) => '$' + (v / 1000).toFixed(1) + 'k'} />
                            <Tooltip formatter={(v: any) => fmt2(v)} />
                            <Line type="monotone" dataKey="Precio" stroke={BRAND} strokeWidth={2.5} dot={{ r: 3 }} connectNulls />
                          </LineChart>
                        </ResponsiveContainer>
                      </div>
                    </div>
                  </>
                )}
              </div>
            )
          )}

          {/* ───────────────── COTIZACIONES ───────────────── */}
          {tab === 'cotizaciones' && (
            arts.length === 0 ? <EmptyState onImport={() => setTab('importar')} /> : (
              <div className="space-y-5">
                <div className="flex items-center justify-between flex-wrap gap-3">
                  <div className={cn('p-4 rounded-xl border flex items-center gap-4', ahorroTotal > 0 ? 'bg-emerald-500/10 border-emerald-500/30' : 'bg-bg-sidebar border-border-dim')}>
                    <div className={cn('p-2 rounded-lg', ahorroTotal > 0 ? 'bg-emerald-500/20 text-emerald-500' : 'bg-bg-accent text-text-dim')}><TrendingDown size={20} /></div>
                    <div>
                      <div className="text-[9px] font-black uppercase text-text-dim tracking-widest">Ahorro potencial del mes</div>
                      <div className={cn('text-2xl font-mono font-black', ahorroTotal > 0 ? 'text-emerald-500' : 'text-text-main')}>{fmt(ahorroTotal)}</div>
                      <div className="text-[9px] text-text-dim">si compramos cada insumo a la mejor cotización cargada</div>
                    </div>
                  </div>
                  <div className="flex items-center gap-4 flex-wrap">
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] font-black uppercase text-text-dim">Cotizaciones de</span>
                      <input type="month" value={cotizPeriod} onChange={e => setCotizPeriod(e.target.value)}
                        className="bg-bg-sidebar border border-border-dim rounded-md px-2 py-1.5 text-[11px] font-bold text-text-main outline-none focus:border-brand-500" />
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] font-black uppercase text-text-dim">Top</span>
                      <select value={topN} onChange={e => setTopN(parseInt(e.target.value))} className="bg-bg-sidebar border border-border-dim rounded-md px-2 py-1.5 text-[11px] font-bold">
                        {[10, 15, 20, 30].map(n => <option key={n} value={n}>{n}</option>)}
                      </select>
                    </div>
                  </div>
                </div>
                <p className="text-[10px] text-text-dim -mt-2">El <b className="text-text-main">TOP de insumos</b> se arma con los datos de compra de <b className="text-text-main">{periodLabel(period)}</b> (el período elegido arriba). Las <b className="text-text-main">cotizaciones</b> se cargan y guardan en <b className="text-text-main">{periodLabel(cotizPeriod)}</b> (podés ir sumando precios nuevos del mes en curso).</p>

                <div className="space-y-3">
                  {cotizRows.map(r => {
                    const d = getDraft(r.code, cotizByCode[r.code]);
                    const validos = d.quotes.filter(q => q.precio > 0);
                    const mejorLive = validos.length ? Math.min(...validos.map(q => q.precio)) : null;
                    return (
                      <div key={r.code} className="bg-bg-sidebar border border-border-dim rounded-xl p-4 shadow-sm">
                        <div className="flex items-start justify-between flex-wrap gap-3 mb-3">
                          <div>
                            <div className="text-[13px] font-black uppercase text-text-main flex items-center gap-2">
                              <Package size={14} className="text-brand-500" /> {r.description || r.code}
                            </div>
                            <div className="text-[10px] text-text-dim font-mono">Cód {r.code} · {r.cantidad.toLocaleString('es-AR')} u/mes · pagado <b className="text-text-main">{fmt2(r.precioActual)}</b>/u</div>
                          </div>
                          {r.ahorroMes > 0 && (
                            <div className="text-right">
                              <div className="text-[9px] font-black uppercase text-emerald-500">Ahorro</div>
                              <div className="text-sm font-mono font-black text-emerald-500">{fmt(r.ahorroMes)}</div>
                            </div>
                          )}
                        </div>

                        {/* Cotizaciones */}
                        <div className="space-y-2">
                          {d.quotes.map((q, qi) => {
                            const dif = q.precio > 0 && r.precioActual > 0 ? ((q.precio - r.precioActual) / r.precioActual) * 100 : null;
                            const esBarato = q.precio > 0 && r.precioActual > 0 && q.precio < r.precioActual;   // más barato que lo que pagás hoy
                            const esMejor = esBarato && mejorLive != null && q.precio === mejorLive;             // el más barato Y por debajo del actual
                            const esCaro = q.precio > 0 && r.precioActual > 0 && q.precio > r.precioActual;      // más caro que hoy
                            return (
                              <div key={qi} className="bg-bg-accent/30 border border-border-dim/60 rounded-lg p-2 space-y-1.5">
                                <div className="flex items-center gap-2">
                                  <input placeholder="Proveedor" value={q.proveedor} disabled={isReadOnly}
                                    onChange={e => { const qs = [...d.quotes]; qs[qi] = { ...qs[qi], proveedor: e.target.value }; setDraftFor(r.code, { ...d, quotes: qs }); }}
                                    className="flex-1 min-w-0 bg-bg-card border border-border-dim rounded-md px-2 py-1.5 text-[11px] font-bold" />
                                  <div className="relative">
                                    <span className="absolute left-2 top-1/2 -translate-y-1/2 text-[10px] text-text-dim">$</span>
                                    <input type="number" placeholder="Precio" value={q.precio || ''} disabled={isReadOnly}
                                      onChange={e => { const qs = [...d.quotes]; qs[qi] = { ...qs[qi], precio: toNum(e.target.value) }; setDraftFor(r.code, { ...d, quotes: qs }); }}
                                      className={cn('w-28 bg-bg-card border rounded-md pl-5 pr-2 py-1.5 text-[11px] font-mono tabular-nums', esMejor ? 'border-emerald-500 text-emerald-600 font-black' : esCaro ? 'border-red-500/40 text-red-500' : 'border-border-dim')} />
                                  </div>
                                  <span className={cn('text-[10px] font-mono w-16 text-right', dif == null ? 'text-text-dim' : dif < 0 ? 'text-emerald-500' : 'text-red-500')}>
                                    {dif != null ? `${dif > 0 ? '+' : ''}${dif.toFixed(0)}%` : ''}
                                  </span>
                                  {esMejor
                                    ? <span className="text-[8px] font-black uppercase bg-emerald-500/20 text-emerald-600 px-1.5 py-0.5 rounded shrink-0">Mejor</span>
                                    : esCaro
                                      ? <span className="text-[8px] font-black uppercase bg-red-500/15 text-red-500 px-1.5 py-0.5 rounded shrink-0">Más caro</span>
                                      : <span className="w-[42px] shrink-0" />}
                                  {!isReadOnly && (
                                    <button onClick={() => { const qs = d.quotes.filter((_, x) => x !== qi); setDraftFor(r.code, { ...d, quotes: qs.length ? qs : [{ proveedor: '', precio: 0, nota: '' }] }); }}
                                      className="text-text-dim hover:text-red-500 p-1"><Trash2 size={13} /></button>
                                  )}
                                </div>
                                <input placeholder="Observación (ej: más barato pero no hace factura A / no recibe cheques)…" value={q.nota || ''} disabled={isReadOnly}
                                  onChange={e => { const qs = [...d.quotes]; qs[qi] = { ...qs[qi], nota: e.target.value }; setDraftFor(r.code, { ...d, quotes: qs }); }}
                                  className="w-full bg-bg-card border border-border-dim/60 rounded-md px-2 py-1 text-[10px] text-text-dim" />
                              </div>
                            );
                          })}
                        </div>

                        <div className="flex items-center justify-between mt-3 flex-wrap gap-2">
                          <div className="flex items-center gap-2">
                            {!isReadOnly && (
                              <button onClick={() => setDraftFor(r.code, { ...d, quotes: [...d.quotes, { proveedor: '', precio: 0, nota: '' }] })}
                                className="flex items-center gap-1 text-[10px] font-bold text-brand-500 hover:text-brand-600"><Plus size={13} /> Agregar cotización</button>
                            )}
                            <input placeholder="Revisado por…" value={d.revisado_por} disabled={isReadOnly}
                              onChange={e => setDraftFor(r.code, { ...d, revisado_por: e.target.value })}
                              className="bg-transparent border-b border-border-dim px-1 py-0.5 text-[10px] text-text-dim w-32" />
                          </div>
                          {!isReadOnly && (
                            <button onClick={() => guardarCotiz(r.code, r.description, r.precioActual, d.quotes, d.revisado_por)} disabled={savingCode === r.code}
                              className="flex items-center gap-1.5 bg-brand-500/10 text-brand-500 border border-brand-500/40 hover:bg-brand-500/20 rounded-md px-3 py-1.5 text-[10px] font-black uppercase tracking-wider">
                              {savingCode === r.code ? <Loader2 size={12} className="animate-spin" /> : <CheckCircle2 size={12} />} Guardar
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )
          )}

          {/* ───────────────── POR DÍA / SEMANA ───────────────── */}
          {tab === 'diario' && (
            <DiarioView detalle={detalle} period={period} onImport={() => setTab('importar')} />
          )}

          {/* ───────────────── IMPORTAR ───────────────── */}
          {tab === 'importar' && (
            <div className="space-y-5 max-w-3xl">
              <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm">
                <h3 className="text-xs font-black uppercase text-brand-500 tracking-wider mb-2">Importar compras de Tango</h3>
                <p className="text-[11px] text-text-dim">Subí el reporte <b>Detalle de Compras por Artículo</b>. Como trae la <b>fecha</b> en cada línea, detecta el mes solo y arma todo (ranking por artículo y por proveedor, evolución y compras por día/semana). Volver a importar un mes <b>reemplaza</b> lo cargado de ese mes.</p>
              </div>

              {msg && (
                <div className={cn('rounded-lg px-4 py-3 text-[11px] font-bold border', msg.kind === 'ok' ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-600' : 'bg-red-500/10 border-red-500/30 text-red-500')}>{msg.text}</div>
              )}

              <ImportCard title="Detalle de Compras por Artículo (un solo archivo)"
                desc="Reporte transaccional de Tango: Fecha · Proveedor · Cód. Artículo · Descripción · Cantidad · Importe."
                busy={busy} disabled={isReadOnly} onFile={importDetalle} />

              {hasData && !isReadOnly && (
                <button onClick={borrarPeriodo} disabled={busy} className="flex items-center gap-1.5 text-[10px] font-bold text-red-500 hover:text-red-600">
                  <Trash2 size={13} /> Borrar importación de {periodLabel(period)}
                </button>
              )}
            </div>
          )}
        </>
      )}

      {/* Modal: detalle de la inflación oficial mes a mes */}
      {showInflDetail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => setShowInflDetail(false)}>
          <div className="bg-bg-main border border-border-dim rounded-xl shadow-xl max-w-md w-full p-5" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-1">
              <h3 className="text-sm font-black uppercase text-brand-500 tracking-wider">Inflación oficial · detalle</h3>
              <button onClick={() => setShowInflDetail(false)} className="text-text-dim hover:text-text-main text-lg leading-none">×</button>
            </div>
            <p className="text-[10px] text-text-dim font-bold uppercase mb-4">Cargada en Estado de Resultado (monthly_inflation) · {span ? `${periodLabel(span.first)} → ${periodLabel(span.last)}` : ''}</p>
            <table className="w-full text-left">
              <thead>
                <tr className="text-[9px] font-black uppercase tracking-wider text-text-dim border-b border-border-dim">
                  <th className="px-2 py-2">Mes</th><th className="px-2 py-2 text-right">Inflación mensual</th><th className="px-2 py-2 text-right">Acumulado</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-dim">
                {(() => { let f = 1; return eerrDetail.map(r => { f *= (1 + (r.pct || 0) / 100); return (
                  <tr key={r.month} className="text-[11px] font-medium">
                    <td className="px-2 py-2 font-bold uppercase text-text-main">{periodLabel(r.month)}</td>
                    <td className="px-2 py-2 text-right font-mono tabular-nums">{r.pct != null ? `${r.pct.toFixed(1)}%` : <span className="text-amber-500">sin carga</span>}</td>
                    <td className="px-2 py-2 text-right font-mono tabular-nums text-text-dim">{`${((f - 1) * 100).toFixed(1)}%`}</td>
                  </tr>
                ); }); })()}
              </tbody>
              <tfoot>
                <tr className="text-[11px] font-black border-t-2 border-border-dim">
                  <td className="px-2 py-2.5 uppercase text-brand-500" colSpan={2}>Acumulado del período</td>
                  <td className="px-2 py-2.5 text-right font-mono tabular-nums">{eerrInfl != null ? `${eerrInfl > 0 ? '+' : ''}${eerrInfl.toFixed(1)}%` : '—'}</td>
                </tr>
              </tfoot>
            </table>
            <p className="text-[8px] text-text-dim font-bold uppercase mt-3 opacity-70">Se compone cada mes cargado del rango, de enero al último con compras. Un mes "sin carga" cuenta como 0% — cargalo en Estado de Resultado para que sume.</p>
          </div>
        </div>
      )}
    </motion.div>
  );
}

// ── Subcomponentes ───────────────────────────────────────────────────────────
function Kpi({ icon, label, value, sub, warn, onClick }: { icon: ReactNode; label: string; value: string; sub?: string; warn?: boolean; onClick?: () => void }) {
  return (
    <div onClick={onClick} className={cn('p-4 rounded-xl border transition-all', warn ? 'bg-amber-500/10 border-amber-500/30' : 'bg-bg-sidebar border-border-dim', onClick && 'cursor-pointer hover:border-brand-500/50 hover:shadow-sm')}>
      <div className="flex items-center gap-1.5 text-text-dim mb-1">{icon}<span className="text-[9px] font-black uppercase tracking-widest">{label}</span></div>
      <div className="text-xl font-mono font-black text-text-main">{value}</div>
      {sub && <div className={cn('text-[9px] font-bold uppercase truncate', onClick ? 'text-brand-500' : 'text-text-dim')}>{sub}</div>}
    </div>
  );
}

function ImportCard({ title, desc, busy, disabled, onFile }: { title: string; desc: string; busy: boolean; disabled?: boolean; onFile: (f: File) => void }) {
  return (
    <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 shadow-sm">
      <h4 className="text-[12px] font-black uppercase text-text-main mb-1">{title}</h4>
      <p className="text-[10px] text-text-dim mb-4 leading-relaxed">{desc}</p>
      <label className={cn('flex items-center justify-center gap-2 border-2 border-dashed rounded-lg py-6 cursor-pointer transition-all',
        disabled ? 'border-border-dim opacity-50 cursor-not-allowed' : 'border-brand-500/40 hover:bg-brand-500/5 text-brand-500')}>
        {busy ? <Loader2 size={18} className="animate-spin" /> : <Upload size={18} />}
        <span className="text-[11px] font-black uppercase tracking-wider">{busy ? 'Procesando…' : 'Subir Excel'}</span>
        <input type="file" accept=".xlsx,.xls" disabled={disabled || busy} className="hidden"
          onChange={e => { const f = e.target.files?.[0]; if (f) onFile(f); e.currentTarget.value = ''; }} />
      </label>
    </div>
  );
}

function EmptyState({ onImport }: { onImport: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center py-16 text-center">
      <div className="p-4 bg-bg-sidebar border border-border-dim rounded-2xl mb-4"><ShoppingCart className="text-text-dim" size={36} /></div>
      <h3 className="text-sm font-black uppercase text-text-main">Sin datos para este período</h3>
      <p className="text-[11px] text-text-dim max-w-sm mt-1 mb-4">Importá el reporte de Tango <b>Detalle de Compras por Artículo</b> para ver indicadores, evolución, compras por día/semana y cotizaciones.</p>
      <button onClick={onImport} className="flex items-center gap-2 bg-brand-500 text-black rounded-md px-4 py-2 text-[11px] font-black uppercase tracking-wider"><Upload size={14} /> Importar reporte</button>
    </div>
  );
}

// ── Vista de compras POR DÍA / SEMANA, por insumo o por proveedor ──────────────
function DiarioView({ detalle, period, onImport }: { detalle: DetalleRow[]; period: string; onImport: () => void }) {
  const [dim, setDim] = useState<'insumo' | 'proveedor'>('insumo');
  const [gran, setGran] = useState<'dia' | 'semana'>('semana');
  const [sel, setSel] = useState<string>('__ALL__');
  const [search, setSearch] = useState('');

  const keyOf = (r: DetalleRow) => dim === 'insumo' ? (r.code || '—') : (r.proveedor || '—');
  const labelOf = (r: DetalleRow) => dim === 'insumo' ? `${r.code || ''}${r.description ? ' · ' + r.description : ''}`.trim() : (r.proveedor || '—');

  // Entidades ordenadas por importe (para el selector)
  const entidades = useMemo(() => {
    const m = new Map<string, { key: string; label: string; total: number }>();
    detalle.forEach(r => { const k = keyOf(r); const e = m.get(k) || { key: k, label: labelOf(r), total: 0 }; e.total += r.importe; if (!e.label && labelOf(r)) e.label = labelOf(r); m.set(k, e); });
    return Array.from(m.values()).sort((a, b) => b.total - a.total);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detalle, dim]);

  const weekOf = (fecha: string) => { const d = parseInt((fecha || '').slice(8, 10), 10); return !d || d <= 7 ? 1 : d <= 14 ? 2 : d <= 21 ? 3 : 4; };

  const serie = useMemo(() => {
    const filtered = sel === '__ALL__' ? detalle : detalle.filter(r => keyOf(r) === sel);
    const buckets = new Map<string, { label: string; importe: number; cantidad: number; n: number; order: number }>();
    filtered.forEach(r => {
      let key: string, label: string, order: number;
      if (gran === 'dia') { key = r.fecha; label = `${(r.fecha || '').slice(8, 10)}/${(r.fecha || '').slice(5, 7)}`; order = parseInt((r.fecha || '').slice(8, 10), 10) || 0; }
      else { const w = weekOf(r.fecha); key = `S${w}`; label = `Sem ${w}`; order = w; }
      const b = buckets.get(key) || { label, importe: 0, cantidad: 0, n: 0, order };
      b.importe += r.importe; b.cantidad += r.cantidad; b.n += 1; buckets.set(key, b);
    });
    return Array.from(buckets.values()).sort((a, b) => a.order - b.order);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detalle, sel, dim, gran]);

  const totalImporte = serie.reduce((s, b) => s + b.importe, 0);
  const totalCant = serie.reduce((s, b) => s + b.cantidad, 0);
  const filteredEnt = search.trim() ? entidades.filter(e => e.label.toLowerCase().includes(search.trim().toLowerCase())) : entidades;
  const selLabel = sel === '__ALL__' ? 'Todas las compras' : (entidades.find(e => e.key === sel)?.label || sel);

  if (!detalle || detalle.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-center">
        <div className="p-4 bg-bg-sidebar border border-border-dim rounded-2xl mb-4"><ShoppingCart className="text-text-dim" size={36} /></div>
        <h3 className="text-sm font-black uppercase text-text-main">Sin detalle diario para {periodLabel(period)}</h3>
        <p className="text-[11px] text-text-dim max-w-sm mt-1 mb-4">Esta vista usa el <b>Detalle de Compras por Artículo</b>. Importá (o volvé a importar) ese archivo para ver las compras por día y por semana.</p>
        <button onClick={onImport} className="flex items-center gap-2 bg-brand-500 text-black rounded-md px-4 py-2 text-[11px] font-black uppercase tracking-wider"><Upload size={14} /> Ir a Importar</button>
      </div>
    );
  }

  const Toggle = ({ opts, value, onChange }: { opts: [string, string][]; value: string; onChange: (v: any) => void }) => (
    <div className="inline-flex gap-1 bg-bg-accent/40 p-1 rounded-lg border border-border-dim/60">
      {opts.map(([k, l]) => (
        <button key={k} onClick={() => onChange(k)}
          className={cn('px-3 py-1.5 text-[10px] font-black uppercase rounded transition-colors', value === k ? 'bg-brand-500 text-white' : 'text-text-dim hover:text-text-main')}>{l}</button>
      ))}
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Toggle opts={[['insumo', 'Por insumo'], ['proveedor', 'Por proveedor']]} value={dim} onChange={(v) => { setDim(v); setSel('__ALL__'); setSearch(''); }} />
        <Toggle opts={[['dia', 'Por día'], ['semana', 'Por semana']]} value={gran} onChange={setGran} />
        <div className="flex items-center gap-2 ml-auto">
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder={`Buscar ${dim}…`}
            className="bg-bg-card border border-border-dim rounded px-3 py-1.5 text-[11px] text-text-main outline-none w-[170px]" />
          <select value={sel} onChange={e => setSel(e.target.value)}
            className="bg-bg-accent border border-border-dim rounded px-2 py-1.5 text-[11px] font-bold text-text-main outline-none max-w-[280px]">
            <option value="__ALL__">Todos (total de compras)</option>
            {filteredEnt.slice(0, 400).map(e => <option key={e.key} value={e.key}>{e.label} — {fmt(e.total)}</option>)}
          </select>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Kpi icon={<DollarSign size={16} />} label="Importe del mes" value={fmt(totalImporte)} sub={selLabel} />
        <Kpi icon={<Package size={16} />} label="Cantidad total" value={totalCant.toLocaleString('es-AR')} sub={gran === 'dia' ? 'por día' : 'por semana'} />
        <Kpi icon={<Building2 size={16} />} label={dim === 'insumo' ? 'Insumos distintos' : 'Proveedores'} value={String(entidades.length)} sub={periodLabel(period)} />
      </div>

      <div className="bg-bg-sidebar border border-border-dim rounded-xl p-4 shadow-sm">
        <h3 className="text-[11px] font-black uppercase text-brand-500 tracking-wider mb-3">{selLabel} · {gran === 'dia' ? 'por día' : 'por semana'}</h3>
        {serie.length === 0 ? (
          <p className="text-[11px] text-text-dim py-8 text-center">Sin compras para esta selección.</p>
        ) : (
          <ResponsiveContainer width="100%" height={260}>
            <BarChart data={serie} margin={{ top: 8, right: 8, left: 8, bottom: 4 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,148,148,.15)" />
              <XAxis dataKey="label" tick={{ fontSize: 10 }} />
              <YAxis tick={{ fontSize: 10 }} tickFormatter={(v: any) => '$' + Math.round(Number(v) / 1000).toLocaleString('es-AR') + 'k'} width={54} />
              <Tooltip formatter={(v: any, n: any) => n === 'importe' ? [fmt(Number(v)), 'Importe'] : [Number(v).toLocaleString('es-AR'), 'Cantidad']}
                contentStyle={{ fontSize: 11, borderRadius: 8 }} />
              <Bar dataKey="importe" fill={BRAND} radius={[4, 4, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        )}
      </div>

      <div className="bg-bg-sidebar border border-border-dim rounded-xl shadow-sm overflow-x-auto">
        <table className="w-full text-left text-[12px]">
          <thead>
            <tr className="text-[9px] font-black uppercase tracking-wider text-text-dim border-b border-border-dim">
              <th className="px-3 py-2">{gran === 'dia' ? 'Día' : 'Semana'}</th>
              <th className="px-3 py-2 text-right"># compras</th>
              <th className="px-3 py-2 text-right">Cantidad</th>
              <th className="px-3 py-2 text-right">Importe</th>
              <th className="px-3 py-2 text-right">% del mes</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border-dim">
            {serie.map(b => (
              <tr key={b.label} className="text-[11px] hover:bg-bg-accent/30">
                <td className="px-3 py-2 font-bold text-text-main">{b.label}</td>
                <td className="px-3 py-2 text-right font-mono text-text-dim">{b.n}</td>
                <td className="px-3 py-2 text-right font-mono text-text-dim">{b.cantidad.toLocaleString('es-AR')}</td>
                <td className="px-3 py-2 text-right font-mono text-text-main">{fmt(b.importe)}</td>
                <td className="px-3 py-2 text-right font-mono text-text-dim">{totalImporte > 0 ? ((b.importe / totalImporte) * 100).toFixed(1) + '%' : '—'}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="text-[11px] font-black border-t-2 border-border-dim bg-bg-accent/30">
              <td className="px-3 py-2.5 uppercase text-text-main">Total</td>
              <td className="px-3 py-2.5 text-right font-mono text-text-dim">{serie.reduce((s, b) => s + b.n, 0)}</td>
              <td className="px-3 py-2.5 text-right font-mono text-text-main">{totalCant.toLocaleString('es-AR')}</td>
              <td className="px-3 py-2.5 text-right font-mono text-text-main">{fmt(totalImporte)}</td>
              <td className="px-3 py-2.5 text-right font-mono text-text-dim">100%</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}
