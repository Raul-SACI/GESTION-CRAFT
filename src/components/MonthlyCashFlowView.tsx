/**
 * SPDX-License-Identifier: Apache-2.0
 * Flujo de Caja Mensual: importa la planilla Excel mensual (formato Google Sheets de CRAFT)
 * y muestra el resumen del mes (saldos por cuenta, ingresos, egresos por sección, neto y acumulado).
 * Guarda en Supabase (tabla monthly_cashflow) tanto los totales como el detalle día por día.
 */
import React, { useState, useEffect } from 'react';
import { motion } from 'motion/react';
import { BarChart3, Upload, Download, Loader2, ArrowUpRight, ArrowDownRight, Calendar, Trash2, ChevronDown, ChevronRight, TrendingUp, LayoutDashboard, AlertTriangle, Target, SlidersHorizontal, RotateCcw } from 'lucide-react';
import {
  ResponsiveContainer, LineChart, Line, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ComposedChart
} from 'recharts';
import * as XLSX from 'xlsx';
import { construirFlujoTango } from '../lib/tangoFlujo';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { cn } from '@/src/lib/utils';
import { supabase } from '../lib/supabase';

// Etiquetas que aparecen en la columna de TOTALES solo en filas de encabezado de sección
const HEADER_AG = new Set(['ingresos iniciales','ingresos','ingresos no operativos','alquileres','servicios','compras','sueldos','impuestos','g. bancarios','otros g.','inversiones','inversion','financiacion','dividendos']);

// Respaldo: si un encabezado de sección viene SIN etiqueta en la columna TOTALES, lo
// reconocemos por el título cuando es inconfundiblemente un encabezado de sección (y no un
// rubro). Devuelve la etiqueta equivalente o null. Se usa solo cuando la celda TOTALES está
// vacía, así no afecta a las planillas que ya traen etiqueta.
const tagPorTituloSeccion = (label: string): string | null => {
  const t = (label || '').trim().toLowerCase();
  if (/^ingresos?\s+no\s+operativ/.test(t)) return 'ingresos no operativos';
  if (/^inversiones?\s+no\s+operativ/.test(t)) return 'financiacion';
  if (/^inversiones?\s+operativ/.test(t)) return 'inversion';
  if (/^dividendos?\b/.test(t) && /no\s*operativ|\(/.test(t)) return 'dividendos'; // "DIVIDENDOS (No operativo)"
  return null;
};

// Estructura por defecto de la plantilla, cuando todavía no hay ningún mes cargado
// del cual copiar las cuentas reales. Los títulos importan (definen si la sección es
// de ingresos, de saldo inicial o de inversiones); la etiqueta solo marca el corte.
const PLANTILLA_SECCIONES: Array<{ titulo: string; tag: string; rubros: string[] }> = [
  { titulo: 'SALDO INICIAL', tag: 'ingresos iniciales', rubros: ['Caja Central', 'Santander', 'BBVA', 'Ciudad', 'Mercado Pago', 'Banco Macro', 'Banco Nación'] },
  // ── OPERATIVO (del negocio) ──
  { titulo: 'Ingresos', tag: 'ingresos', rubros: ['Ingresos en efectivo Caja Central (retiros)', 'Ingresos Tarjetas - Santander', 'Ingresos Pedidos Ya - BBVA', 'Ingresos Mercado Pago', 'Otros Ingresos Ordinarios'] },
  { titulo: 'Alquileres y Comisiones', tag: 'alquileres', rubros: ['Barrio Norte', 'Barrio Sur', 'Perón', 'Tafí Viejo', 'Mercato', 'Flip', 'Mate de Luna Y Oficina', 'Comisiones Socios Sucursales', 'Otros'] },
  { titulo: 'Servicios', tag: 'servicios', rubros: ['Luz', 'Agua', 'Gas', 'Telefonía e Internet', 'Informaticos', 'Otros'] },
  { titulo: 'Compras y contrataciones', tag: 'compras', rubros: ['Pago a Proveedores', 'Honorarios profesionales', 'Pago Servicio de Limpieza', 'Maxiconsumo', 'Gomez Pardo', 'Mercofrut'] },
  { titulo: 'Sueldos', tag: 'sueldos', rubros: ['Sueldos Sucursales', 'Sueldos Administración', 'Sueldos Producción', 'Sueldos Almacén y Mantenimiento', 'Sueldo Encargados', 'Adelantos de Sueldo', 'Variables', 'Otros Conceptos de Sueldos', 'Sueldos Socios', 'Pago de F931/ Salud Pública'] },
  { titulo: 'Impuestos', tag: 'impuestos', rubros: ['Retenciones sufridas', 'Pago de Planes AFIP', 'Otros Pagos de AFIP', 'Impuestos Municipales', 'Impuestos Provinciales', 'Otros'] },
  { titulo: 'Gastos Bancarios - Tarjetas', tag: 'g. bancarios', rubros: ['Gastos Bancarios (comisiones e impuestos)', 'Gastos Payway/Getnet', 'Pago Tarjeta de Crédito', 'Otros'] },
  { titulo: 'OTROS GASTOS', tag: 'otros g.', rubros: ['Mantenimiento/Reparacion', 'Uniformes', 'Eventos', 'Publicidad', 'Librería', 'Logisticos', 'Legales', 'Seguros', 'Cartas/Tarjetas/Folletos', 'Otros'] },
  { titulo: 'Inversiones Operativas', tag: 'inversion', rubros: ['Compra de Máquinas Y Muebles', 'Compra de Equipamiento menor'] },
  // ── NO OPERATIVO (ingresos extraordinarios, inversión y financiación) ──
  { titulo: 'Ingresos No Operativos', tag: 'ingresos no operativos', rubros: ['Acreditación de Préstamos', 'Otros Ingresos no Operativos'] },
  { titulo: 'Inversiones No Operativas - Financiación', tag: 'financiacion', rubros: ['Compra de Moneda Extranjera', 'Pago de Préstamos (cuotas)', 'Obras de Remodelación', 'Obras de Apertura', 'Otras Marcas', 'Otras Inversiones'] },
  { titulo: 'DIVIDENDOS (No operativo)', tag: 'dividendos', rubros: ['Dividendos'] },
];

// La etiqueta de la columna TOTALES solo sirve para que el importador detecte que la
// fila abre una sección: cualquier valor de HEADER_AG sirve. Se elige el más parecido
// al título nada más que para que la planilla se lea bien.
const tagParaTitulo = (titulo: string): string => {
  const t = (titulo || '').toLowerCase();
  if (t.includes('saldo inicial')) return 'ingresos iniciales';
  if (t.startsWith('ingreso')) return /no\s*operativ|extraordinari|no\s*corriente/.test(t) ? 'ingresos no operativos' : 'ingresos';
  if (t.includes('alquiler')) return 'alquileres';
  if (t.includes('servicio')) return 'servicios';
  if (t.includes('compra')) return 'compras';
  if (t.includes('sueldo')) return 'sueldos';
  if (t.includes('impuesto')) return 'impuestos';
  if (t.includes('banc') || t.includes('tarjeta')) return 'g. bancarios';
  if (t.includes('dividendo')) return 'dividendos';
  if (t.includes('inversion') || t.includes('inversión') || t.includes('remodelaci'))
    return /no\s*operativ/.test(t) ? 'financiacion' : 'inversion';
  if (t.includes('financiaci') || t.includes('prestamo') || t.includes('préstamo')) return 'financiacion';
  return 'otros g.';
};

interface Rubro { nombre: string; total: number; dias: Record<number, number>; }
interface Seccion { titulo: string; rubros: Rubro[]; total: number; }
interface MonthData {
  month: string;
  resumen: Record<string, Record<number, number> & { __total?: number }>; // filas de arriba
  resumenTotales: Record<string, number>;
  secciones: Seccion[];
  dias: number[];
}

const MONTH_NAMES = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
const fmt = (n: number) => `$${(n || 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtShort = (n: number) => {
  const abs = Math.abs(n);
  if (abs >= 1e9) return `$${(n / 1e9).toFixed(1)}MM`;
  if (abs >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
  return `$${Math.round(n)}`;
};
const monthShort = (m: string) => { const [y, mm] = m.split('-'); return `${MONTH_NAMES[parseInt(mm) - 1].slice(0, 3)} ${y.slice(2)}`; };

// Suma diaria de una sección (todas sus cuentas/rubros) para un día dado
const seccionDia = (s: Seccion, dia: number) => s.rubros.reduce((a, r) => a + (r.dias[dia] || 0), 0);
// ¿La sección es de ingresos?
const esSeccionIngreso = (s: Seccion) => s.titulo.toLowerCase().startsWith('ingreso') && !s.titulo.toUpperCase().includes('SALDO');
// ¿Es la sección de saldo inicial (cuentas)?
const esSaldoInicial = (s: Seccion) => s.titulo.toUpperCase().includes('SALDO INICIAL');

// ¿Es la sección de Inversiones? (el título suele ser "Inversiones y Cuotas Prestamo")
const esSeccionInversiones = (s: Seccion) => s.titulo.toLowerCase().includes('inversion');
// Devuelve la sección de inversiones de un mes (o null)
const inversionesDeMes = (md: MonthData): Seccion | null => md.secciones.find(esSeccionInversiones) || null;

// ── Clasificación del flujo: operativo (del negocio) vs no operativo (inversión/financiación) ──
// Permite separar el flujo "corriente" del que no lo es, para leer la salud real del negocio.
//   saldo  = saldo inicial (no es movimiento)
//   op-in  = ingreso operativo (ventas)
//   op-eg  = egreso operativo (alquiler, servicios, compras, sueldos, impuestos, etc.)
//   no-in  = ingreso NO operativo (acreditación de préstamos, aportes de socios, extraordinarios)
//   inv    = inversión (obras de remodelación, otras inversiones)   → egreso no operativo
//   fin    = financiación (pago de préstamos/cuotas, dividendos)     → egreso no operativo
type Flujo = 'saldo' | 'op-in' | 'op-eg' | 'no-in' | 'inv' | 'fin';
// ¿El título declara explícitamente si es operativo o no? (p.ej. "Inversiones Operativas",
// "Inversiones No Operativas", "Ingresos No Operativos", "Dividendos (No operativo)").
// Cuando lo hace, le creemos al título y NO reclasificamos por rubro.
const seccionEsExplicita = (t: string) =>
  /\boperativ|no\s*corriente|extraordinari|financiaci|dividendo/.test(t);
const flujoDeSeccion = (titulo: string): Flujo => {
  const t = (titulo || '').toLowerCase();
  if (t.includes('saldo inicial')) return 'saldo';
  const noOp = /no\s*operativ|no\s*corriente|extraordinari/.test(t);
  const esOp = /\boperativ/.test(t) && !noOp; // "operativa/operativo" explícito y afirmativo
  if (t.startsWith('ingreso')) {
    if (noOp || /financ/.test(t)) return 'no-in';
    return 'op-in';
  }
  // El título manda cuando aclara operativo / no operativo.
  if (esOp) return 'op-eg';   // "Inversiones Operativas" → egreso operativo
  if (noOp) return 'inv';     // "Inversiones No Operativas" → egreso no operativo
  // Gastos bancarios / tarjetas son OPERATIVOS aunque el título mencione "préstamos".
  if (t.includes('banc') || t.includes('tarjeta')) return 'op-eg';
  if (t.includes('dividendo')) return 'fin';
  if (t.includes('financiaci') || t.includes('prestamo') || t.includes('préstamo')) return 'fin';
  if (t.includes('inversion') || t.includes('inversión') || t.includes('remodelaci')) return 'inv';
  return 'op-eg';
};
// Clasificación a nivel de RUBRO: parte del flujo de la sección y, SOLO si el título no
// declara el tipo, lo ajusta por el nombre del rubro. Así separamos bien las secciones
// mixtas viejas (p.ej. "Inversiones y Cuotas Préstamo", donde compra de equipamiento/
// máquinas es operativo pero pago de préstamos, obras, otras inversiones y dividendos no),
// sin pisar las secciones nuevas donde el usuario ya aclaró Operativas / No Operativas.
const flujoDeRubro = (seccionTitulo: string, rubroNombre: string): Flujo => {
  const base = flujoDeSeccion(seccionTitulo);
  // Saldo e ingresos se clasifican por sección (no se desglosan por rubro acá).
  if (base === 'saldo' || base === 'op-in' || base === 'no-in') return base;
  const r = (rubroNombre || '').toLowerCase();
  // Compra de moneda extranjera: SIEMPRE no operativa, aun en una sección operativa.
  if (/moneda\s+extranjera/.test(r)) return 'inv';
  // Si el título ya declara operativo / no operativo, se respeta tal cual.
  if (seccionEsExplicita((seccionTitulo || '').toLowerCase())) return base;
  // Rubros NO operativos aunque la sección sea operativa.
  if (/pago\s+de\s+pr[eé]stamo|cuota.*pr[eé]stamo|pr[eé]stamo.*cuota/.test(r)) return 'fin';
  if (/dividendo/.test(r)) return 'fin';
  if (/obra|remodelaci|apertura/.test(r)) return 'inv';
  if (/otras?\s+inversion|inversion.*socio|aporte.*socio/.test(r)) return 'inv';
  // Rubros operativos aunque la sección sea de inversión (compra de equipamiento/máquinas).
  if (/compra.*(m[aá]quina|mueble|equipamiento|equipo|utensilio|herramienta)/.test(r)) return 'op-eg';
  return base;
};
const esFlujoIngreso = (f: Flujo) => f === 'op-in' || f === 'no-in';
const esFlujoNoOperativo = (f: Flujo) => f === 'no-in' || f === 'inv' || f === 'fin';
// Suma operativo / no operativo de un mes (neto cada uno), clasificando cada RUBRO.
// netoTotal = operativo + noOperativo.
function flujosDeMes(md: MonthData | null | undefined) {
  let ingOp = 0, egrOp = 0, ingNoOp = 0, egrNoOp = 0;
  (md?.secciones || []).forEach(s => {
    if (flujoDeSeccion(s.titulo) === 'saldo') return;
    s.rubros.forEach(r => {
      const f = flujoDeRubro(s.titulo, r.nombre);
      const v = r.total || 0;
      if (f === 'op-in') ingOp += v;
      else if (f === 'op-eg') egrOp += Math.abs(v);
      else if (f === 'no-in') ingNoOp += v;
      else egrNoOp += Math.abs(v); // inv + fin
    });
  });
  const operativo = ingOp - egrOp;
  const noOperativo = ingNoOp - egrNoOp;
  return { ingOp, egrOp, ingNoOp, egrNoOp, operativo, noOperativo, netoTotal: operativo + noOperativo };
}

// Totales de ingresos y egresos de un mes por DÉCADA del mes (1-10, 11-20, 21-fin)
function porDecada(md: MonthData) {
  const tramos = [
    { label: '1 a 10', desde: 1, hasta: 10, ingresos: 0, egresos: 0 },
    { label: '11 a 20', desde: 11, hasta: 20, ingresos: 0, egresos: 0 },
    { label: '21 a fin', desde: 21, hasta: 31, ingresos: 0, egresos: 0 },
  ];
  md.secciones.forEach(s => {
    if (esSaldoInicial(s)) return;
    const ingreso = esSeccionIngreso(s);
    s.rubros.forEach(r => {
      Object.entries(r.dias).forEach(([d, val]) => {
        const dia = parseInt(d);
        const t = tramos.find(t => dia >= t.desde && dia <= t.hasta);
        if (t) { if (ingreso) t.ingresos += val; else t.egresos += Math.abs(val); }
      });
    });
  });
  return tramos.map(t => ({ ...t, neto: t.ingresos - t.egresos }));
}

// Punto de equilibrio de caja de un mes: día en que los ingresos acumulados
// alcanzan a cubrir los egresos totales del mes. Devuelve null si no hay egresos.
// `excluidas` es un Set de nombres de cuenta (rubros) a NO considerar en el cálculo.
function puntoEquilibrioDeMes(md: MonthData, excluidas?: Set<string>) {
  const exc = excluidas || new Set<string>();
  const dias = md.dias || [];
  // Egresos e ingresos totales recalculados sumando solo las cuentas NO excluidas
  let egresosTotales = 0;
  let ingresosTotales = 0;
  md.secciones.forEach(s => {
    if (esSaldoInicial(s)) return;
    const ingreso = esSeccionIngreso(s);
    s.rubros.forEach(r => {
      if (exc.has(r.nombre)) return;
      const totalRubro = Object.values(r.dias).reduce((a, v) => a + v, 0);
      if (ingreso) ingresosTotales += totalRubro;
      else egresosTotales += Math.abs(totalRubro);
    });
  });
  if (egresosTotales <= 0) return null;
  let ingAcum = 0;
  let diaCubierto: number | null = null;
  for (const d of dias) {
    let ingDia = 0;
    md.secciones.forEach(s => {
      if (esSaldoInicial(s)) return;
      if (esSeccionIngreso(s)) {
        s.rubros.forEach(r => { if (!exc.has(r.nombre)) ingDia += (r.dias[d] || 0); });
      }
    });
    ingAcum += ingDia;
    if (ingAcum >= egresosTotales) { diaCubierto = d; break; }
  }
  return { alcanzado: diaCubierto !== null, dia: diaCubierto, egresosTotales, ingresosTotales };
}

// Convierte un valor de celda (número o texto "$ 1.234,56" / "$ 1,234.56" / "-$ 1234") a número.
// Soporta separadores en formato es-AR (1.234,56) y US (1,234.56) detectando cuál es el decimal.
function parseMoney(v: any): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'number') return v;
  let s = String(v).trim();
  if (!s) return 0;
  const neg = s.includes('-');
  s = s.replace(/[^\d.,]/g, '');
  if (!s) return 0;
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma > lastDot) {
    // decimal = coma (es-AR): quitar puntos de miles, coma -> punto
    s = s.replace(/\./g, '').replace(',', '.');
  } else if (lastDot > lastComma) {
    // decimal = punto (US): quitar comas de miles
    s = s.replace(/,/g, '');
  } else {
    // sin separador decimal claro: quitar ambos como miles
    s = s.replace(/[.,]/g, '');
  }
  const n = parseFloat(s);
  if (isNaN(n)) return 0;
  return neg ? -Math.abs(n) : n;
}

export default function MonthlyCashFlowView({ isReadOnly }: { isReadOnly?: boolean }) {
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [months, setMonths] = useState<string[]>([]);
  const [selectedMonth, setSelectedMonth] = useState<string>('');
  const [data, setData] = useState<MonthData | null>(null);
  const [prevData, setPrevData] = useState<MonthData | null>(null); // mes anterior, para la variación %
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({});
  const [activeTab, setActiveTab] = useState<'resumen' | 'analisis' | 'control' | 'mapeo'>('resumen');
  const [mapeoOverrides, setMapeoOverrides] = useState<Record<string, { clase: string; destino: string; nat: string }>>({});
  const [mapeoSearch, setMapeoSearch] = useState('');
  const [savingMapeo, setSavingMapeo] = useState(false);
  const [saldoIniEdit, setSaldoIniEdit] = useState<Record<string, string>>({});
  const [saldoRealEdit, setSaldoRealEdit] = useState<Record<string, string>>({});
  const [saldoInfoIniEdit, setSaldoInfoIniEdit] = useState<Record<string, string>>({});
  const [savingSaldos, setSavingSaldos] = useState(false);
  const [allData, setAllData] = useState<MonthData[]>([]); // todos los meses, para comparar
  // Mes/año a usar al importar (selector previo)
  const now = new Date();
  const [importMonth, setImportMonth] = useState<number>(now.getMonth() + 1);
  const [importYear, setImportYear] = useState<number>(now.getFullYear());

  useEffect(() => { loadMonths(); }, []);
  useEffect(() => { if (selectedMonth) loadMonth(selectedMonth); }, [selectedMonth]);
  useEffect(() => { if (activeTab === 'analisis') loadAllData(); }, [activeTab, months.join(',')]);

  // Sincronizar los inputs del control de saldos cuando cambia el mes cargado.
  useEffect(() => {
    const t = (data as any)?._tango;
    if (!t) { setSaldoIniEdit({}); setSaldoRealEdit({}); setSaldoInfoIniEdit({}); if (activeTab === 'control') setActiveTab('resumen'); return; }
    const ini: Record<string, string> = {};
    (t.saldosCanal || []).forEach((s: any) => { ini[s.canal] = String(s.inicial ?? 0); });
    const real: Record<string, string> = {};
    Object.entries(t.saldosReales || {}).forEach(([k, v]) => { real[k] = String(v); });
    const infoIni: Record<string, string> = {};
    (t.informativos || []).forEach((i: any) => { infoIni[i.medio] = String(i.inicial ?? 0); });
    setSaldoIniEdit(ini);
    setSaldoRealEdit(real);
    setSaldoInfoIniEdit(infoIni);
  }, [data]);

  // Guardar los saldos editados (inicial + real) y recalcular los finales.
  const guardarSaldosControl = async () => {
    if (!data || !selectedMonth) return;
    const t = (data as any)._tango;
    if (!t) return;
    setSavingSaldos(true);
    try {
      const saldosCanal = (t.saldosCanal || []).map((s: any) => {
        const inicial = parseMoney(saldoIniEdit[s.canal] ?? s.inicial);
        return { ...s, inicial, final: inicial + (s.movimiento || 0) };
      });
      const saldosReales: Record<string, number> = {};
      Object.entries(saldoRealEdit).forEach(([k, v]) => { if (String(v).trim() !== '') saldosReales[k] = parseMoney(v); });
      const informativos = (t.informativos || []).map((i: any) => {
        const inicial = parseMoney(saldoInfoIniEdit[i.medio] ?? i.inicial);
        return { ...i, inicial, final: inicial + (i.movimiento || 0) };
      });
      const firstDay = data.dias[0] || 1;
      const secciones = data.secciones.map(s => {
        if (!/saldo inicial/i.test(s.titulo)) return s;
        const rubros = s.rubros.map(r => {
          const sc = saldosCanal.find((x: any) => x.canal === r.nombre);
          return sc ? { ...r, total: sc.inicial, dias: { ...r.dias, [firstDay]: sc.inicial } } : r;
        });
        return { ...s, rubros, total: rubros.reduce((a, r) => a + r.total, 0) };
      });
      const nuevoData: any = { ...data, secciones, _tango: { ...t, saldosCanal, saldosReales, informativos } };
      const { error } = await supabase.from('monthly_cashflow').upsert({
        id: selectedMonth, month: selectedMonth, data: nuevoData, imported_at: new Date().toISOString(),
      }, { onConflict: 'month' });
      if (error) throw error;
      setData(nuevoData);
      alert('Saldos guardados.');
    } catch (err: any) {
      alert('Error al guardar: ' + (err.message || err));
    }
    setSavingSaldos(false);
  };

  // Cargar los overrides de mapeo guardados por Contaduría (una vez).
  useEffect(() => {
    (async () => {
      const { data: mrow } = await supabase.from('tes_config').select('value').eq('key', 'tango_mapeo').maybeSingle();
      const ov = (mrow?.value as any)?.overrides;
      if (ov && typeof ov === 'object') setMapeoOverrides(ov);
    })().catch(() => {});
  }, []);

  const guardarMapeo = async () => {
    if (isReadOnly) { alert('Tu rol tiene acceso de SOLO LECTURA.'); return; }
    setSavingMapeo(true);
    try {
      const { error } = await supabase.from('tes_config').upsert(
        { key: 'tango_mapeo', value: { overrides: mapeoOverrides }, updated_at: new Date().toISOString() },
        { onConflict: 'key' });
      if (error) throw error;
      alert('Mapeo guardado. Volvé a importar el mes para aplicar los cambios al flujo.');
    } catch (err: any) {
      alert('Error al guardar el mapeo: ' + (err.message || err));
    }
    setSavingMapeo(false);
  };

  const loadAllData = async () => {
    try {
      const { data: rows } = await supabase.from('monthly_cashflow').select('data').order('month', { ascending: true });
      setAllData((rows || []).map((r: any) => r.data as MonthData).filter(Boolean));
    } catch (e) { console.error('Error cargando análisis:', e); }
  };

  const loadMonths = async () => {
    setLoading(true);
    try {
      const { data: rows } = await supabase.from('monthly_cashflow').select('month').order('month', { ascending: false });
      const ms = (rows || []).map((r: any) => r.month);
      setMonths(ms);
      if (ms.length && !selectedMonth) setSelectedMonth(ms[0]);
    } catch (e) { console.error('Error cargando meses:', e); }
    setLoading(false);
  };

  const loadMonth = async (month: string) => {
    try {
      const { data: row } = await supabase.from('monthly_cashflow').select('data').eq('month', month).maybeSingle();
      if (row?.data) setData(row.data as MonthData);
      else setData(null);
    } catch (e) { console.error('Error cargando mes:', e); }
    // Cargar el mes CALENDARIO anterior para la variación % (si no hay datos, queda null).
    try {
      const [y, m] = month.split('-').map(Number);
      const pm = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
      const { data: prow } = await supabase.from('monthly_cashflow').select('data').eq('month', pm).maybeSingle();
      setPrevData(prow?.data ? (prow.data as MonthData) : null);
    } catch (e) { setPrevData(null); }
  };

  const monthLabel = (m: string) => {
    if (!m) return '';
    const [y, mm] = m.split('-');
    return `${MONTH_NAMES[parseInt(mm) - 1]} ${y}`;
  };

  // ===== Importación del Excel =====
  const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (isReadOnly) { alert('Tu rol tiene acceso de SOLO LECTURA.'); return; }
    const file = e.target.files?.[0];
    if (!file) return;
    setImporting(true);
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: 'array' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const grid: any[][] = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });

      // Fila 0 = DIA: detectar columnas de días (1..31) y la columna de TOTALES
      const headerRow = grid[0] || [];
      const dayCols: Record<number, number> = {}; // colIndex -> dayNumber
      let totalCol = -1;
      for (let c = 1; c < headerRow.length; c++) {
        const v = headerRow[c];
        if (typeof v === 'number' && v >= 1 && v <= 31) dayCols[c] = v;
        else if (v && String(v).toUpperCase().includes('TOTAL')) { totalCol = c; break; }
      }
      const dias = Object.values(dayCols).sort((a, b) => a - b);

      // Pedir el mes al que corresponde la planilla (con un valor sugerido)
      const sugerido = `${importYear}-${String(importMonth).padStart(2, '0')}`;
      const mesInput = window.prompt(
        '¿A qué mes corresponde esta planilla?\n\nEscribilo en formato AAAA-MM (año-mes).\nEjemplos: 2026-01 para Enero 2026, 2026-02 para Febrero 2026.',
        sugerido
      );
      if (!mesInput) { setImporting(false); e.target.value = ''; return; }
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mesInput.trim())) {
        alert('Mes inválido. Usá el formato AAAA-MM, por ejemplo 2026-02.');
        setImporting(false); e.target.value = '';
        return;
      }
      const month = mesInput.trim();

      // Confirmar antes de guardar: indicar si crea uno nuevo o reemplaza uno existente
      const yaExiste = months.includes(month);
      const totIngresosArchivo = (() => {
        // pequeño preview del total de ingresos para que el usuario verifique que es el archivo correcto
        for (let r = 1; r < grid.length; r++) {
          const lab = (grid[r]?.[0] != null ? String(grid[r][0]).trim().toLowerCase() : '');
          if (lab === 'total ingresos') return totalCol >= 0 ? parseMoney(grid[r][totalCol]) : 0;
        }
        return 0;
      })();
      const confirmMsg =
        `Vas a importar la planilla para: ${monthLabel(month)}\n\n` +
        `Total Ingresos detectado: $${totIngresosArchivo.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}\n` +
        `Días detectados: ${dias.length}\n\n` +
        (yaExiste
          ? `⚠️ Ya hay una planilla cargada para ${monthLabel(month)}. Se REEMPLAZARÁ por esta.\n\n`
          : `Se creará una nueva planilla para este mes.\n\n`) +
        `¿Confirmás?`;
      if (!window.confirm(confirmMsg)) { setImporting(false); e.target.value = ''; return; }

      const cellNum = (r: number, c: number) => parseMoney(grid[r]?.[c]);
      const labelOf = (r: number) => (grid[r]?.[0] != null ? String(grid[r][0]).trim() : '');
      const agText = (r: number) => (totalCol >= 0 && grid[r]?.[totalCol] != null ? String(grid[r][totalCol]).trim().toLowerCase() : '');

      // Filas de resumen (arriba): Saldo Inicial, Total Ingresos, Total Egresos, Neto, Acumulado, Ajustes
      const resumen: any = {};
      const resumenTotales: Record<string, number> = {};
      const resumenLabels = ['saldo inicial', 'total ingresos', 'total egresos', 'neto', 'acumulado', 'ajustes'];
      // Secciones
      const secciones: Seccion[] = [];
      let cur: Seccion | null = null;

      for (let r = 1; r < grid.length; r++) {
        const label = labelOf(r);
        if (!label) continue;
        const lower = label.toLowerCase();
        const ag = agText(r);

        // ¿Encabezado de sección? (la celda de totales tiene una etiqueta conocida).
        // Se chequea PRIMERO para que el header "SALDO INICIAL" de la sección de cuentas
        // no se confunda con la fila de resumen "Saldo Inicial".
        // Si no hay etiqueta, se intenta reconocer el encabezado por el título (respaldo).
        if (HEADER_AG.has(ag) || (!ag && tagPorTituloSeccion(label))) {
          cur = { titulo: label, rubros: [], total: 0 };
          secciones.push(cur);
          continue;
        }

        // Resumen superior (antes de la primera sección)
        const matchResumen = resumenLabels.find(rl => lower.startsWith(rl));
        if (matchResumen && secciones.length === 0) {
          const perDay: Record<number, number> = {};
          Object.entries(dayCols).forEach(([c, d]) => { perDay[d] = cellNum(r, parseInt(c)); });
          resumen[matchResumen] = perDay;
          resumenTotales[matchResumen] = totalCol >= 0 ? cellNum(r, totalCol) : 0;
          continue;
        }

        // ¿Total de sección?
        if (lower.startsWith('total')) {
          if (cur) cur.total = totalCol >= 0 ? cellNum(r, totalCol) : 0;
          continue;
        }
        // Rubro normal
        if (cur) {
          const perDay: Record<number, number> = {};
          Object.entries(dayCols).forEach(([c, d]) => { const val = cellNum(r, parseInt(c)); if (val !== 0) perDay[d] = val; });
          cur.rubros.push({ nombre: label, total: totalCol >= 0 ? cellNum(r, totalCol) : 0, dias: perDay });
        }
      }

      // ── Totales robustos ──
      // La columna TOTALES de la plantilla casi siempre viene vacía (eran fórmulas de
      // Google Sheets que no exportan un valor). Por eso NO nos apoyamos en ella: todos
      // los totales se recalculan sumando los valores por día.
      const firstDay = dias[0];
      const lastDay = dias[dias.length - 1];
      const sumDias = (d: Record<number, number>) => Object.values(d || {}).reduce((a, v) => a + (Number(v) || 0), 0);
      secciones.forEach(s => {
        s.rubros.forEach(r => { r.total = sumDias(r.dias); });
        s.total = s.rubros.reduce((a, r) => a + r.total, 0);
      });

      // Totales de resumen (KPIs de arriba): preferimos lo que traiga la columna TOTALES;
      // si vino vacío, los derivamos de las filas de resumen por día y, como último recurso,
      // de las propias secciones.
      const sumPerDay = (pd: any) => Object.values(pd || {}).reduce((a: number, v: any) => a + (Number(v) || 0), 0);
      let ingSec = 0, egrSec = 0, saldoIniSec = 0;
      secciones.forEach(s => {
        const t = s.titulo.toLowerCase();
        if (t.includes('saldo inicial')) saldoIniSec += s.rubros.reduce((a, r) => a + (r.dias[firstDay] || 0), 0);
        else if (t.startsWith('ingreso')) ingSec += s.total;
        else egrSec += s.rubros.reduce((a, r) => a + Math.abs(r.total), 0);
      });
      const setIfZero = (label: string, val: number) => { if (!resumenTotales[label]) resumenTotales[label] = val; };
      setIfZero('total ingresos', sumPerDay(resumen['total ingresos']) || ingSec);
      setIfZero('total egresos', Math.abs(sumPerDay(resumen['total egresos'])) || egrSec);
      setIfZero('saldo inicial', (resumen['saldo inicial']?.[firstDay]) || saldoIniSec);
      setIfZero('acumulado', (resumen['acumulado']?.[lastDay]) || ((resumenTotales['saldo inicial'] || 0) + (resumenTotales['total ingresos'] || 0) - (resumenTotales['total egresos'] || 0)));
      setIfZero('neto', (resumenTotales['total ingresos'] || 0) - (resumenTotales['total egresos'] || 0));

      const monthData: MonthData = { month, resumen, resumenTotales, secciones, dias };

      // Guardar en Supabase
      const { error } = await supabase.from('monthly_cashflow').upsert({
        id: month, month, data: monthData, imported_at: new Date().toISOString(),
      }, { onConflict: 'month' });
      if (error) throw error;

      await loadMonths();
      setSelectedMonth(month);
      setData(monthData);
      alert(`Planilla de ${monthLabel(month)} importada correctamente: ${secciones.length} secciones, ${dias.length} días.`);
    } catch (err: any) {
      console.error('Error importando:', err);
      alert('Error al importar la planilla: ' + (err.message || err));
    }
    setImporting(false);
    e.target.value = '';
  };

  // ===== Importar diario de asientos de TANGO (flujo automático) =====
  // Lee el reporte "detalle de comprobantes de tesorería", clasifica cada cuenta
  // automáticamente (ver lib/tangoFlujo) y arma el MonthData. Encadena el saldo inicial
  // por canal desde el saldo final del mes anterior (si ya fue importado).
  const handleImportTango = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (isReadOnly) { alert('Tu rol tiene acceso de SOLO LECTURA.'); return; }
    const file = e.target.files?.[0];
    if (!file) return;
    setImporting(true);
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: 'array' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const rows: any[] = XLSX.utils.sheet_to_json(ws, { defval: '' });
      if (!rows.length || !('COD_CTA' in rows[0])) {
        alert('No reconozco este archivo como el diario de TANGO.\nTiene que tener columnas N_INTERNO, FECHA, COD_CTA, DEBE, HABER…');
        setImporting(false); e.target.value = ''; return;
      }

      // Detectar el mes a partir de la FECHA (serial de Excel) más frecuente
      const fechas = rows.map(r => r.FECHA).filter((x: any) => typeof x === 'number') as number[];
      let sugerido = `${importYear}-${String(importMonth).padStart(2, '0')}`;
      if (fechas.length) {
        const mid = fechas.sort((a, b) => a - b)[Math.floor(fechas.length / 2)];
        const d = new Date(Math.round((mid - 25569) * 86400 * 1000));
        sugerido = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      }
      const mesInput = window.prompt(
        '¿A qué mes corresponde este diario de TANGO?\n\nFormato AAAA-MM (año-mes). Ej: 2026-11.',
        sugerido
      );
      if (!mesInput) { setImporting(false); e.target.value = ''; return; }
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mesInput.trim())) {
        alert('Mes inválido. Usá el formato AAAA-MM, por ejemplo 2026-11.');
        setImporting(false); e.target.value = ''; return;
      }
      const month = mesInput.trim();

      // Encadenar saldos iniciales (canal e informativos) desde el saldo final del mes anterior
      const [yy, mm] = month.split('-').map(Number);
      const pm = mm === 1 ? `${yy - 1}-12` : `${yy}-${String(mm - 1).padStart(2, '0')}`;
      const saldosIni: Record<string, number> = {};
      const saldosInfoIni: Record<string, number> = {};
      const { data: prow } = await supabase.from('monthly_cashflow').select('data').eq('month', pm).maybeSingle();
      const prevTango = (prow?.data as any)?._tango;
      if (prevTango?.saldosCanal) prevTango.saldosCanal.forEach((s: any) => { saldosIni[s.canal] = s.final; });
      if (prevTango?.informativos) prevTango.informativos.forEach((i: any) => { if (typeof i.final === 'number') saldosInfoIni[i.medio] = i.final; });

      // Cargar los overrides de mapeo que Contaduría haya guardado
      let overrides: any = {};
      const { data: mrow } = await supabase.from('tes_config').select('value').eq('key', 'tango_mapeo').maybeSingle();
      if ((mrow?.value as any)?.overrides) overrides = (mrow!.value as any).overrides;

      const res = construirFlujoTango(rows, saldosIni, month, { saldosInfoIniciales: saldosInfoIni, overrides });
      const yaExiste = months.includes(month);
      const msg =
        `Diario TANGO → ${monthLabel(month)}\n\n` +
        `Asientos procesados: ${res.asientos}\n` +
        `Total Ingresos: ${fmt(res.monthData.resumenTotales['total ingresos'])}\n` +
        `Total Egresos: ${fmt(res.monthData.resumenTotales['total egresos'])}\n` +
        `Neto: ${fmt(res.monthData.resumenTotales['neto'])}\n` +
        (res.sinClasificar > 0 ? `Sin clasificar: ${fmt(res.sinClasificar)}\n` : '') +
        (res.sinMapear.length ? `⚠️ Cuentas sin mapear: ${res.sinMapear.length}\n` : '') +
        (Object.keys(overrides).length ? `Reclasificaciones aplicadas: ${Object.keys(overrides).length}\n` : '') +
        `\nSALDO FINAL calculado (controlar contra TANGO):\n` +
        res.saldosCanal.map((s: any) => `  ${s.canal}: ${fmt(s.final)}`).join('\n') +
        `\n\n` +
        (Object.keys(saldosIni).length
          ? 'Saldos iniciales encadenados del mes anterior.'
          : '⚠️ No hay mes anterior importado: los saldos iniciales arrancan en 0 (ajustalos luego).') +
        `\n\n` +
        (yaExiste ? `⚠️ Ya existe ${monthLabel(month)}. Se REEMPLAZARÁ.` : `Se creará ${monthLabel(month)}.`) +
        `\n\n¿Confirmás?`;
      if (!window.confirm(msg)) { setImporting(false); e.target.value = ''; return; }

      const dataToSave: any = {
        ...res.monthData,
        _tango: {
          saldosCanal: res.saldosCanal,
          informativos: res.informativos,
          sinClasificar: res.sinClasificar,
          sinMapear: res.sinMapear,
          cuentas: res.cuentas,
        },
      };
      const { error } = await supabase.from('monthly_cashflow').upsert({
        id: month, month, data: dataToSave, imported_at: new Date().toISOString(),
      }, { onConflict: 'month' });
      if (error) throw error;

      await loadMonths();
      setSelectedMonth(month);
      setData(res.monthData);
      alert(`✅ Diario de ${monthLabel(month)} importado.\nRevisá el control de saldos contra los saldos reales de TANGO.`);
    } catch (err: any) {
      console.error('Error importando TANGO:', err);
      alert('Error al importar el diario TANGO: ' + (err.message || err));
    }
    setImporting(false);
    e.target.value = '';
  };

  // ===== Plantilla modelo para cargar los meses que faltan =====
  // Se arma con la MISMA estructura que espera handleImport. Si ya hay un mes cargado,
  // se copian sus secciones y cuentas (con los importes vacíos) para no tener que
  // reescribir el plan de cuentas; si no hay ninguno, se usa el modelo por defecto.
  const descargarPlantilla = () => {
    const sugerido = `${importYear}-${String(importMonth).padStart(2, '0')}`;
    const mesInput = window.prompt(
      '¿Para qué mes querés la plantilla?\n\nEscribilo en formato AAAA-MM (año-mes).\nSe generan las columnas de días que tiene ese mes.\nEjemplos: 2026-01 para Enero 2026, 2026-02 para Febrero 2026.',
      sugerido
    );
    if (!mesInput) return;
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mesInput.trim())) {
      alert('Mes inválido. Usá el formato AAAA-MM, por ejemplo 2026-02.');
      return;
    }
    const month = mesInput.trim();
    const [y, m] = month.split('-').map(Number);
    const cantDias = new Date(y, m, 0).getDate();
    const dias = Array.from({ length: cantDias }, (_, i) => i + 1);

    // Estructura: el modelo NUEVO (operativo/no operativo) o copiar la del mes que se está
    // viendo. Si hay un mes cargado se pregunta, porque copiar conserva el plan de cuentas
    // real pero arrastra la estructura vieja; el modelo nuevo ya viene separado por flujo.
    const hayMes = Boolean(data && data.secciones?.length);
    let usarModeloNuevo = true;
    if (hayMes) {
      usarModeloNuevo = window.confirm(
        '¿Qué estructura querés en la plantilla?\n\n' +
        '• Aceptar → MODELO NUEVO, ya separado en Operativo / No Operativo ' +
        '(Ingresos Operativos, Ingresos No Operativos, Inversión, Financiación).\n\n' +
        '• Cancelar → copiar la estructura del mes que estás viendo (conserva tus cuentas, ' +
        'pero mantiene la estructura vieja).'
      );
    }
    const base = (hayMes && !usarModeloNuevo)
      ? data!.secciones.map(s => ({
          titulo: s.titulo,
          tag: tagParaTitulo(s.titulo),
          rubros: s.rubros.map(r => r.nombre)
        }))
      : PLANTILLA_SECCIONES;
    const copiadaDeMes = hayMes && !usarModeloNuevo;

    const vacias = () => dias.map(() => null);
    const grid: any[][] = [];

    // Fila 0: DIA + los días + TOTALES (el importador corta en la primera celda con "TOTAL")
    grid.push(['DIA', ...dias, 'TOTALES']);

    // Resumen superior. Tiene que ir ANTES de la primera sección: el importador solo lo
    // reconoce mientras no haya abierto ninguna.
    ['Saldo Inicial', 'Total Ingresos', 'Total Egresos', 'Neto', 'Acumulado', 'Ajustes']
      .forEach(lbl => grid.push([lbl, ...vacias(), null]));

    grid.push([]); // separador visual, el importador ignora las filas sin etiqueta

    base.forEach(sec => {
      // Encabezado de sección: título en la columna A y la etiqueta en TOTALES
      grid.push([sec.titulo, ...vacias(), sec.tag]);
      sec.rubros.forEach(nombre => grid.push([nombre, ...vacias(), null]));
      grid.push([`TOTAL ${sec.titulo}`, ...vacias(), null]);
      grid.push([]);
    });

    const ws = XLSX.utils.aoa_to_sheet(grid);
    ws['!cols'] = [{ wch: 34 }, ...dias.map(() => ({ wch: 11 })), { wch: 16 }];

    // Hoja aparte con las reglas del formato, para que la planilla no se rompa al editarla
    const ayuda: any[][] = [
      ['PLANTILLA DE FLUJO DE CAJA MENSUAL'],
      [`Generada para: ${monthLabel(month)} (${cantDias} días)`],
      [copiadaDeMes
        ? `Las secciones y cuentas se copiaron de la planilla de ${monthLabel(selectedMonth)} que ya tenés cargada.`
        : 'Estructura: MODELO NUEVO, separado en Operativo / No Operativo. Las cuentas son un ejemplo: renombralas o agregá las tuyas.'],
      [],
      ['CÓMO COMPLETARLA'],
      ['1', 'Cargá los importes de cada cuenta en la columna del día que corresponde.'],
      ['2', 'Podés renombrar, agregar o borrar cuentas dentro de cada sección.'],
      ['3', 'Los egresos se pueden cargar en positivo o en negativo: el sistema usa el valor absoluto.'],
      ['4', 'Las celdas vacías o en cero simplemente no se cargan.'],
      ['5', 'Cuando termines, subila con el botón "Importar Excel" y elegí el mes.'],
      [],
      ['QUÉ NO HAY QUE TOCAR'],
      ['A', 'La fila 1: tiene que seguir siendo DIA, los números de día y TOTALES al final.'],
      ['B', 'La última columna (TOTALES) en las filas de encabezado de sección.'],
      ['', 'Ese texto es lo que le indica al sistema dónde empieza cada sección.'],
      ['', `Valores válidos: ${Array.from(HEADER_AG).join(' · ')}`],
      ['C', 'Las 6 filas de resumen de arriba (Saldo Inicial, Total Ingresos, Total Egresos,'],
      ['', 'Neto, Acumulado, Ajustes) tienen que quedar ANTES de la primera sección.'],
      ['D', 'Las filas que empiezan con la palabra TOTAL se leen como el total de la sección,'],
      ['', 'así que no le pongas ese nombre a una cuenta.'],
      [],
      ['NOMBRES DE SECCIÓN CON SIGNIFICADO'],
      ['', 'Si el título contiene "SALDO INICIAL" se trata como saldos de cuentas, no como movimiento.'],
      ['', 'Si el título empieza con "INGRESO" se suma como ingreso; el resto se toma como egreso.'],
      ['', 'Si el título contiene "INVERSION" o "FINANCIACION" aparece como NO operativo.'],
      [],
      ['OPERATIVO vs NO OPERATIVO (flujo del negocio)'],
      ['', 'OPERATIVO (del negocio): ventas y gastos corrientes (alquiler, servicios, compras, sueldos, impuestos, etc.).'],
      ['', 'NO OPERATIVO: "INGRESOS NO OPERATIVOS" (acreditación de préstamos, aportes de socios, extraordinarios),'],
      ['', '              "INVERSIÓN" (obras de remodelación, otras inversiones) y "FINANCIACIÓN" (pago de préstamos, dividendos).'],
      ['', 'Poné cada movimiento en la sección que corresponda para que el Flujo Operativo refleje solo el negocio.'],
    ];
    const wsAyuda = XLSX.utils.aoa_to_sheet(ayuda);
    wsAyuda['!cols'] = [{ wch: 5 }, { wch: 100 }];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'FLUJO DE CAJA');
    XLSX.utils.book_append_sheet(wb, wsAyuda, 'INSTRUCCIONES');
    XLSX.writeFile(wb, `plantilla_flujo_caja_${month}.xlsx`);
  };

  const eliminarMes = async () => {
    if (isReadOnly || !selectedMonth) return;
    if (!window.confirm(`¿Eliminar la planilla de ${monthLabel(selectedMonth)}?`)) return;
    try {
      await supabase.from('monthly_cashflow').delete().eq('month', selectedMonth);
      setData(null);
      await loadMonths();
      setSelectedMonth('');
    } catch (e: any) { alert('Error: ' + (e.message || e)); }
  };

  const toggleSection = (t: string) => setOpenSections(p => ({ ...p, [t]: !p[t] }));

  // Totales derivados para las tarjetas
  const saldoInicialResumen = data?.resumenTotales['saldo inicial'] || 0;
  // Si el resumen no trajo el saldo inicial, lo calculamos sumando el PRIMER día de cada cuenta
  // (Caja Central, Santander, etc.) de la sección "SALDO INICIAL".
  const primerDia = data?.dias?.[0];
  const saldoSeccionCuentas = (data?.secciones || [])
    .filter(s => s.titulo.toUpperCase().includes('SALDO INICIAL'))
    .reduce((acc, s) => acc + s.rubros.reduce((a, r) => a + (primerDia != null ? (r.dias[primerDia] || 0) : 0), 0), 0);
  const saldoInicial = saldoInicialResumen || saldoSeccionCuentas;
  const acumulado = data?.resumenTotales['acumulado'] || 0;

  // Flujo operativo (del negocio) vs no operativo (inversión + financiación).
  const flujos = flujosDeMes(data);
  const prevFlujos = flujosDeMes(prevData);

  // Equivalentes del MES ANTERIOR (para la variación de las tarjetas de arriba).
  const prevPrimerDia = prevData?.dias?.[0];
  const prevSaldoInicial = prevData?.resumenTotales['saldo inicial']
    || (prevData?.secciones || [])
      .filter(s => s.titulo.toUpperCase().includes('SALDO INICIAL'))
      .reduce((acc, s) => acc + s.rubros.reduce((a, r) => a + (prevPrimerDia != null ? (r.dias[prevPrimerDia] || 0) : 0), 0), 0);
  const prevAcumulado = prevData?.resumenTotales['acumulado'] || 0;

  // ── Variación % vs el mes anterior (para categorías e ítems del Resumen) ──
  const nrm = (s: string) => (s || '').trim().toUpperCase();
  const prevSecByTitulo: Record<string, Seccion> = {};
  (prevData?.secciones || []).forEach(s => { prevSecByTitulo[nrm(s.titulo)] = s; });
  const prevRubroTotal = (titulo: string, nombre: string): number | null => {
    const ps = prevSecByTitulo[nrm(titulo)];
    if (!ps) return null;
    const pr = ps.rubros.find(r => nrm(r.nombre) === nrm(nombre));
    return pr ? pr.total : null;
  };
  // Badge de variación: verde si es favorable (ingreso sube / egreso baja), rojo si no.
  const VarPct = ({ cur, prev, esIngreso }: { cur: number; prev: number | null; esIngreso: boolean }) => {
    if (prev == null || prev === 0) {
      return <span className="text-[9px] font-mono font-bold text-text-dim/60">{prev === 0 ? (cur !== 0 ? 'nuevo' : '—') : 's/d'}</span>;
    }
    const pct = ((cur - prev) / Math.abs(prev)) * 100;
    const up = pct > 0.05, down = pct < -0.05;
    const favorable = esIngreso ? up : down;
    const color = (!up && !down) ? 'text-text-dim/70' : favorable ? 'text-emerald-500' : 'text-red-500';
    return <span className={cn('text-[9px] font-mono font-bold', color)} title={`Mes anterior: ${fmt(prev)}`}>{up ? '▲' : down ? '▼' : ''}{pct > 0 ? '+' : ''}{pct.toFixed(1)}%</span>;
  };

  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="space-y-6">
      {/* Cabecera */}
      <div className="flex flex-wrap justify-between items-end gap-4">
        <div>
          <h2 className="text-xl font-black uppercase text-text-main tracking-widest flex items-center gap-2">
            <BarChart3 className="text-brand-500" size={24} /> Flujo de Caja Mensual
          </h2>
          <p className="text-[10px] text-text-dim font-bold uppercase tracking-widest mt-1 opacity-70">
            Importá tu planilla mensual y visualizá el resumen
          </p>
        </div>
        <div className="flex gap-2 items-center flex-wrap">
          {months.length > 0 && (
            <div className="relative">
              <Calendar size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-text-dim" />
              <select value={selectedMonth} onChange={e => setSelectedMonth(e.target.value)}
                className="bg-bg-card border border-border-dim rounded pl-8 pr-3 py-2 text-[11px] font-bold text-text-main outline-none focus:border-brand-500 appearance-none">
                {months.map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}
              </select>
            </div>
          )}
          {data && !isReadOnly && (
            <button onClick={eliminarMes}
              className="flex items-center gap-1.5 bg-red-500/10 text-red-500 border border-red-500/30 px-3 py-2 rounded text-[10px] font-black uppercase tracking-widest hover:bg-red-500/20 transition-all"
              title="Eliminar la planilla del mes seleccionado">
              <Trash2 size={14} /> Eliminar
            </button>
          )}
          <button onClick={descargarPlantilla}
            className="flex items-center gap-1.5 bg-bg-card border border-border-dim text-text-main px-3 py-2 rounded text-[10px] font-black uppercase tracking-widest hover:border-brand-500 hover:text-brand-500 transition-all"
            title="Descargar una plantilla Excel vacía con el formato que espera el importador">
            <Download size={14} /> Plantilla
          </button>
          <label className={cn("flex items-center gap-2 bg-bg-card border border-border-dim text-text-main px-3 py-2 rounded text-[10px] font-black uppercase tracking-widest cursor-pointer hover:border-emerald-500 hover:text-emerald-500 transition-all", importing && "opacity-50 pointer-events-none")}
            title="Importar el diario de asientos de TANGO (flujo automático). Clasifica cada cuenta y arma el flujo solo.">
            {importing ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} Importar TANGO
            <input type="file" accept=".xlsx,.xls" className="hidden" onChange={handleImportTango} disabled={importing || isReadOnly} />
          </label>
          <label className={cn("flex items-center gap-2 bg-brand-500 text-white px-4 py-2 rounded text-[10px] font-black uppercase tracking-widest cursor-pointer hover:bg-brand-600 transition-all", importing && "opacity-50 pointer-events-none")}>
            {importing ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} Importar Excel
            <input type="file" accept=".xlsx,.xls" className="hidden" onChange={handleImport} disabled={importing || isReadOnly} />
          </label>
        </div>
      </div>

      {loading ? (
        <div className="py-16 flex justify-center"><Loader2 size={26} className="animate-spin text-brand-500" /></div>
      ) : !data ? (
        <div className="bg-bg-sidebar border border-dashed border-border-dim rounded-xl p-12 text-center">
          <BarChart3 size={40} className="mx-auto text-text-dim opacity-40 mb-4" />
          <p className="text-[12px] font-black uppercase text-text-main tracking-widest mb-2">No hay ninguna planilla cargada</p>
          <p className="text-[10px] text-text-dim font-bold uppercase tracking-widest opacity-70">Tocá "Importar Excel" para cargar tu flujo de caja mensual</p>
        </div>
      ) : (
        <>
          {/* Pestañas */}
          <div className="flex gap-1 bg-bg-accent/40 rounded-lg p-1 w-fit">
            <button onClick={() => setActiveTab('resumen')}
              className={cn("flex items-center gap-1.5 px-4 py-2 rounded text-[10px] font-black uppercase tracking-widest transition-all",
                activeTab === 'resumen' ? "bg-brand-500 text-white" : "text-text-dim hover:text-text-main")}>
              <LayoutDashboard size={13} /> Resumen
            </button>
            <button onClick={() => setActiveTab('analisis')}
              className={cn("flex items-center gap-1.5 px-4 py-2 rounded text-[10px] font-black uppercase tracking-widest transition-all",
                activeTab === 'analisis' ? "bg-brand-500 text-white" : "text-text-dim hover:text-text-main")}>
              <TrendingUp size={13} /> Análisis
            </button>
            {(data as any)?._tango && (
              <button onClick={() => setActiveTab('control')}
                className={cn("flex items-center gap-1.5 px-4 py-2 rounded text-[10px] font-black uppercase tracking-widest transition-all",
                  activeTab === 'control' ? "bg-brand-500 text-white" : "text-text-dim hover:text-text-main")}>
                <Target size={13} /> Control TANGO
              </button>
            )}
            {(data as any)?._tango?.cuentas && (
              <button onClick={() => setActiveTab('mapeo')}
                className={cn("flex items-center gap-1.5 px-4 py-2 rounded text-[10px] font-black uppercase tracking-widest transition-all",
                  activeTab === 'mapeo' ? "bg-brand-500 text-white" : "text-text-dim hover:text-text-main")}>
                <SlidersHorizontal size={13} /> Mapeo
              </button>
            )}
          </div>

          {activeTab === 'resumen' && (<>
          {/* Tarjetas de resumen: foco en el flujo del negocio vs. lo no operativo */}
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
            {[
              { label: 'Saldo Inicial', val: saldoInicial, prev: prevData ? prevSaldoInicial : null, esIngreso: true, color: 'text-text-main' },
              { label: 'Flujo Operativo', sub: 'del negocio', val: flujos.operativo, prev: prevData ? prevFlujos.operativo : null, esIngreso: true, color: flujos.operativo >= 0 ? 'text-emerald-500' : 'text-red-500' },
              { label: 'Flujo No Operativo', sub: 'inversión + financiación', val: flujos.noOperativo, prev: prevData ? prevFlujos.noOperativo : null, esIngreso: true, color: flujos.noOperativo >= 0 ? 'text-emerald-500' : 'text-red-500' },
              { label: 'Neto Total', sub: 'operativo + no operativo', val: flujos.netoTotal, prev: prevData ? prevFlujos.netoTotal : null, esIngreso: true, color: flujos.netoTotal >= 0 ? 'text-emerald-500' : 'text-red-500' },
              { label: 'Acumulado', val: acumulado, prev: prevData ? prevAcumulado : null, esIngreso: true, color: 'text-brand-500' },
            ].map(c => (
              <div key={c.label} className="bg-bg-sidebar border border-border-dim rounded-xl p-4">
                <p className="text-[8px] font-black uppercase tracking-[0.2em] text-text-dim mb-0.5">{c.label}</p>
                {c.sub && <p className="text-[7px] font-bold uppercase tracking-wider text-text-dim/60 mb-1">{c.sub}</p>}
                <div className="flex items-end justify-between gap-2">
                  <p className={cn("text-[15px] font-mono font-black", c.color)}>{fmt(c.val)}</p>
                  <span className="mb-0.5"><VarPct cur={c.val} prev={c.prev} esIngreso={c.esIngreso} /></span>
                </div>
              </div>
            ))}
          </div>

          {/* Desglose: ingresos/egresos operativos y no operativos */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {[
              { label: 'Ingresos Operativos', val: flujos.ingOp, color: 'text-emerald-500' },
              { label: 'Egresos Operativos', val: flujos.egrOp, color: 'text-red-500' },
              { label: 'Ingresos No Operativos', val: flujos.ingNoOp, color: 'text-emerald-400' },
              { label: 'Egresos No Operativos', val: flujos.egrNoOp, color: 'text-red-400' },
            ].map(c => (
              <div key={c.label} className="bg-bg-accent/20 border border-border-dim/60 rounded-lg px-4 py-2.5 flex items-center justify-between">
                <span className="text-[8px] font-black uppercase tracking-[0.15em] text-text-dim">{c.label}</span>
                <span className={cn("text-[12px] font-mono font-black", c.color)}>{fmt(c.val)}</span>
              </div>
            ))}
          </div>

          {/* Saldo inicial por cuenta */}
          {data.secciones.filter(s => s.titulo.toUpperCase().includes('SALDO INICIAL')).map(s => (
            <div key={s.titulo} className="bg-bg-sidebar border border-border-dim rounded-xl overflow-hidden">
              <div className="px-5 py-3 border-b border-border-dim bg-bg-accent/30">
                <h3 className="text-[11px] font-black uppercase text-text-main tracking-widest">Saldo Inicial por Cuenta</h3>
              </div>
              <div className="grid grid-cols-2 md:grid-cols-3 gap-2 p-4">
                {s.rubros.map(r => {
                  const valCuenta = primerDia != null ? (r.dias[primerDia] || 0) : r.total;
                  return (
                    <div key={r.nombre} className="bg-bg-accent/30 border border-border-dim/40 rounded px-3 py-2 flex items-center justify-between">
                      <span className="text-[10px] font-black uppercase text-text-dim truncate">{r.nombre}</span>
                      <span className="text-[11px] font-mono font-black text-text-main">{fmt(valCuenta)}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}

          {/* Secciones agrupadas en OPERATIVO vs NO OPERATIVO, clasificando cada RUBRO.
              Una sección mixta (p.ej. la vieja "Inversiones y Cuotas Préstamo") aparece en
              los dos grupos, cada vez con los rubros que le corresponden y su subtotal. */}
          {(() => {
            const noSaldo = data.secciones.filter(s => !esSaldoInicial(s));
            const enGrupo = (titulo: string, nombre: string, group: 'op' | 'no') =>
              group === 'op' ? !esFlujoNoOperativo(flujoDeRubro(titulo, nombre)) : esFlujoNoOperativo(flujoDeRubro(titulo, nombre));
            // Subtotal del mismo subconjunto de rubros en el mes anterior (o null).
            const prevSubtotal = (titulo: string, group: 'op' | 'no'): number | null => {
              const ps = prevSecByTitulo[nrm(titulo)];
              if (!ps) return null;
              return ps.rubros.filter(r => enGrupo(titulo, r.nombre, group)).reduce((a, r) => a + (r.total || 0), 0);
            };
            const renderSec = (s: Seccion, group: 'op' | 'no') => {
              const esIngreso = esFlujoIngreso(flujoDeSeccion(s.titulo));
              const rubros = s.rubros.filter(r => enGrupo(s.titulo, r.nombre, group));
              if (!rubros.length) return null;
              const subtotal = rubros.reduce((a, r) => a + (r.total || 0), 0);
              const parcial = rubros.length < s.rubros.length; // sección repartida entre grupos
              const key = `${group}:${s.titulo}`;
              const isOpen = openSections[key] ?? false;
              return (
                <div key={key} className="bg-bg-sidebar border border-border-dim rounded-xl overflow-hidden">
                  <button onClick={() => toggleSection(key)} className="w-full px-5 py-3 border-b border-border-dim flex items-center justify-between hover:bg-bg-accent/20 transition-all">
                    <div className="flex items-center gap-2">
                      {isOpen ? <ChevronDown size={15} className="text-text-dim" /> : <ChevronRight size={15} className="text-text-dim" />}
                      <h3 className="text-[11px] font-black uppercase text-text-main tracking-widest">{s.titulo}</h3>
                      <span className="text-[8px] font-bold text-text-dim uppercase">({rubros.length})</span>
                      {parcial && <span className="text-[7px] font-black uppercase tracking-wider text-amber-500 bg-amber-500/10 rounded px-1.5 py-0.5">parte</span>}
                    </div>
                    <div className="flex items-center gap-3">
                      <VarPct cur={subtotal} prev={prevSubtotal(s.titulo, group)} esIngreso={esIngreso} />
                      <span className={cn("text-[13px] font-mono font-black", esIngreso ? "text-emerald-500" : "text-red-500")}>{fmt(subtotal)}</span>
                    </div>
                  </button>
                  {isOpen && (
                    <div className="divide-y divide-border-dim/30">
                      {rubros.map(r => (
                        <div key={r.nombre} className="px-5 py-2 flex items-center justify-between hover:bg-bg-accent/10">
                          <span className="text-[10px] font-bold text-text-dim uppercase">{r.nombre}</span>
                          <div className="flex items-center gap-3">
                            <VarPct cur={r.total} prev={prevRubroTotal(s.titulo, r.nombre)} esIngreso={esIngreso} />
                            <span className={cn("text-[11px] font-mono font-black", r.total < 0 ? "text-red-400" : "text-text-main")}>{fmt(r.total)}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            };
            const vistasOp = noSaldo.map(s => renderSec(s, 'op')).filter(Boolean);
            const vistasNo = noSaldo.map(s => renderSec(s, 'no')).filter(Boolean);
            const GrupoHeader = ({ titulo, subtitulo, neto, netoPrev }: { titulo: string; subtitulo: string; neto: number; netoPrev: number | null }) => (
              <div className="flex items-center justify-between px-1 pt-2">
                <div>
                  <h3 className="text-[11px] font-black uppercase tracking-widest text-text-main">{titulo}</h3>
                  <p className="text-[8px] font-bold uppercase tracking-wider text-text-dim/60">{subtitulo}</p>
                </div>
                <div className="flex items-center gap-2">
                  <VarPct cur={neto} prev={netoPrev} esIngreso={true} />
                  <span className={cn("text-[13px] font-mono font-black", neto >= 0 ? "text-emerald-500" : "text-red-500")}>{fmt(neto)}</span>
                </div>
              </div>
            );
            return (
              <div className="space-y-3">
                <GrupoHeader titulo="Operativo · del negocio" subtitulo="Ventas menos gastos corrientes = flujo operativo" neto={flujos.operativo} netoPrev={prevData ? prevFlujos.operativo : null} />
                {vistasOp}
                {vistasNo.length > 0 && (
                  <div className="pt-2">
                    <GrupoHeader titulo="No Operativo · inversión y financiación" subtitulo="Préstamos, obras, inversiones y dividendos" neto={flujos.noOperativo} netoPrev={prevData ? prevFlujos.noOperativo : null} />
                    <div className="space-y-3 mt-3">{vistasNo}</div>
                  </div>
                )}
              </div>
            );
          })()}
          </>)}

          {activeTab === 'analisis' && (
            <AnalysisTab allData={allData} currentMonth={data} monthLabel={monthLabel} monthShort={monthShort} />
          )}

          {activeTab === 'control' && (data as any)?._tango && (() => {
            const t = (data as any)._tango;
            const saldos = (t.saldosCanal || []) as any[];
            const informativos = (t.informativos || []) as any[];
            const sinMapear = (t.sinMapear || []) as any[];
            // Totales calculados con los saldos iniciales editados en vivo
            let totFinal = 0, totReal = 0, hayReal = false;
            const filas = saldos.map(s => {
              const inicial = parseMoney(saldoIniEdit[s.canal] ?? s.inicial);
              const final = inicial + (s.movimiento || 0);
              const realStr = saldoRealEdit[s.canal] ?? '';
              const tieneReal = String(realStr).trim() !== '';
              const real = tieneReal ? parseMoney(realStr) : null;
              const dif = real == null ? null : real - final;
              totFinal += final;
              if (real != null) { totReal += real; hayReal = true; }
              return { canal: s.canal, inicial, mov: s.movimiento || 0, final, real, dif };
            });
            return (
              <div className="space-y-5">
                {/* Control de saldos por canal */}
                <div className="bg-bg-sidebar border border-border-dim rounded-xl overflow-hidden">
                  <div className="px-4 py-3 border-b border-border-dim flex items-center justify-between flex-wrap gap-2">
                    <div className="flex items-center gap-2">
                      <Target size={15} className="text-brand-500" />
                      <h3 className="text-[12px] font-black uppercase tracking-widest text-text-main">Control de Saldos por Canal</h3>
                    </div>
                    <button onClick={guardarSaldosControl} disabled={savingSaldos || isReadOnly}
                      className={cn("flex items-center gap-1.5 bg-brand-500 text-white px-3 py-1.5 rounded text-[10px] font-black uppercase tracking-widest hover:bg-brand-600 transition-all", (savingSaldos || isReadOnly) && "opacity-50 pointer-events-none")}>
                      {savingSaldos ? <Loader2 size={13} className="animate-spin" /> : null} Guardar
                    </button>
                  </div>
                  <p className="px-4 pt-3 text-[10px] text-text-dim font-bold leading-relaxed">
                    Contaduría carga el <b>saldo inicial</b> (se encadena del mes anterior) y el <b>saldo real</b> de cada canal según TANGO.
                    La <b>diferencia</b> debe dar $0: si no, falta clasificar algún movimiento.
                  </p>
                  <div className="overflow-x-auto p-4">
                    <table className="w-full text-[11px]">
                      <thead>
                        <tr className="text-text-dim uppercase tracking-wider text-[9px] font-black border-b border-border-dim">
                          <th className="text-left py-2 pr-3">Canal</th>
                          <th className="text-right py-2 px-2">Saldo Inicial</th>
                          <th className="text-right py-2 px-2">Movimiento</th>
                          <th className="text-right py-2 px-2">Final Calculado</th>
                          <th className="text-right py-2 px-2">Saldo Real (TANGO)</th>
                          <th className="text-right py-2 pl-2">Diferencia</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filas.map(f => (
                          <tr key={f.canal} className="border-b border-border-dim/40">
                            <td className="py-2 pr-3 font-bold text-text-main">{f.canal}</td>
                            <td className="py-1.5 px-2 text-right">
                              <input type="text" inputMode="decimal" disabled={isReadOnly}
                                value={saldoIniEdit[f.canal] ?? ''}
                                onChange={e => setSaldoIniEdit(p => ({ ...p, [f.canal]: e.target.value }))}
                                className="w-28 bg-bg-card border border-border-dim rounded px-2 py-1 text-right text-text-main focus:border-brand-500 outline-none" />
                            </td>
                            <td className={cn("py-2 px-2 text-right font-mono", f.mov >= 0 ? "text-emerald-500" : "text-red-500")}>{fmt(f.mov)}</td>
                            <td className="py-2 px-2 text-right font-mono font-bold text-text-main">{fmt(f.final)}</td>
                            <td className="py-1.5 px-2 text-right">
                              <input type="text" inputMode="decimal" disabled={isReadOnly} placeholder="—"
                                value={saldoRealEdit[f.canal] ?? ''}
                                onChange={e => setSaldoRealEdit(p => ({ ...p, [f.canal]: e.target.value }))}
                                className="w-28 bg-bg-card border border-border-dim rounded px-2 py-1 text-right text-text-main focus:border-brand-500 outline-none" />
                            </td>
                            <td className={cn("py-2 pl-2 text-right font-mono font-black",
                              f.dif == null ? "text-text-dim" : Math.abs(f.dif) < 1 ? "text-emerald-500" : "text-red-500")}>
                              {f.dif == null ? '—' : fmt(f.dif)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr className="border-t-2 border-border-dim font-black text-text-main">
                          <td className="py-2 pr-3 uppercase text-[9px] tracking-wider">Total</td>
                          <td></td><td></td>
                          <td className="py-2 px-2 text-right font-mono">{fmt(totFinal)}</td>
                          <td className="py-2 px-2 text-right font-mono">{hayReal ? fmt(totReal) : '—'}</td>
                          <td className={cn("py-2 pl-2 text-right font-mono",
                            !hayReal ? "text-text-dim" : Math.abs(totReal - totFinal) < 1 ? "text-emerald-500" : "text-red-500")}>
                            {hayReal ? fmt(totReal - totFinal) : '—'}
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </div>

                {/* Informativos: tarjeta y cheques diferidos (previsión) */}
                {informativos.length > 0 && (
                  <div className="bg-bg-sidebar border border-border-dim rounded-xl overflow-hidden">
                    <div className="px-4 py-3 border-b border-border-dim flex items-center gap-2">
                      <Calendar size={15} className="text-purple-500" />
                      <h3 className="text-[12px] font-black uppercase tracking-widest text-text-main">Previsión: Tarjeta y Cheques Diferidos</h3>
                    </div>
                    <p className="px-4 pt-3 text-[10px] text-text-dim font-bold leading-relaxed">
                      <b>Saldo inicial</b> (encadenado del mes anterior) + <b>variación del mes</b> (lo emitido/consumido
                      menos lo pagado) = <b>total a pagar</b> previsto. No resta en el flujo al originarse: el egreso
                      entra cuando impacta en un canal.
                    </p>
                    <div className="p-4 grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {informativos.map((i: any) => {
                        const inicial = parseMoney(saldoInfoIniEdit[i.medio] ?? i.inicial);
                        const total = inicial + (i.movimiento || 0);
                        return (
                          <div key={i.medio} className="bg-bg-card border border-border-dim rounded-lg p-3 space-y-2">
                            <p className="text-[10px] font-black uppercase tracking-wider text-text-dim">{i.medio}</p>
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[9px] font-bold uppercase tracking-wider text-text-dim">Saldo inicial</span>
                              <input type="text" inputMode="decimal" disabled={isReadOnly}
                                value={saldoInfoIniEdit[i.medio] ?? ''}
                                onChange={e => setSaldoInfoIniEdit(p => ({ ...p, [i.medio]: e.target.value }))}
                                className="w-28 bg-bg-sidebar border border-border-dim rounded px-2 py-1 text-right text-[11px] text-text-main focus:border-brand-500 outline-none" />
                            </div>
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[9px] font-bold uppercase tracking-wider text-text-dim">Variación mes</span>
                              <span className={cn("text-[11px] font-mono font-bold", (i.movimiento || 0) > 0 ? "text-red-500" : "text-emerald-500")}>{fmt(i.movimiento || 0)}</span>
                            </div>
                            <div className="flex items-center justify-between gap-2 pt-1 border-t border-border-dim/40">
                              <span className="text-[9px] font-black uppercase tracking-wider text-text-main">Total a pagar</span>
                              <span className={cn("text-[15px] font-black", total > 0 ? "text-red-500" : "text-emerald-500")}>{fmt(total)}</span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Avisos: sin clasificar / sin mapear */}
                {(t.sinClasificar > 0 || sinMapear.length > 0) && (
                  <div className="bg-amber-500/10 border border-amber-500/40 rounded-xl p-4 space-y-2">
                    <div className="flex items-center gap-2">
                      <AlertTriangle size={15} className="text-amber-500" />
                      <h3 className="text-[12px] font-black uppercase tracking-widest text-amber-600">A Revisar</h3>
                    </div>
                    {t.sinClasificar > 0 && (
                      <p className="text-[11px] text-text-main font-bold">
                        Movimientos sin clasificar: <b>{fmt(t.sinClasificar)}</b> (canal sin contrapartida clara).
                      </p>
                    )}
                    {sinMapear.length > 0 && (
                      <div className="text-[11px] text-text-main font-bold">
                        Cuentas sin mapear ({sinMapear.length}):
                        <ul className="mt-1 ml-4 list-disc text-[10px] font-normal text-text-dim">
                          {sinMapear.slice(0, 10).map((c: any) => <li key={c.cod}>{c.cod} — {c.desc}</li>)}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })()}

          {activeTab === 'mapeo' && (data as any)?._tango?.cuentas && (() => {
            const cuentas = ((data as any)._tango.cuentas || []) as any[];
            // Unir cuentas vistas con overrides guardados que no estén en este mes
            const porCod = new Map<string, any>();
            cuentas.forEach(c => porCod.set(c.cod, c));
            Object.keys(mapeoOverrides).forEach(cod => {
              if (!porCod.has(cod)) porCod.set(cod, { cod, desc: '(cuenta no vista este mes)', ...mapeoOverrides[cod], override: true });
            });
            const q = mapeoSearch.trim().toLowerCase();
            const lista = Array.from(porCod.values())
              .filter(c => !q || c.cod.toLowerCase().includes(q) || String(c.desc).toLowerCase().includes(q))
              .sort((a, b) => a.cod.localeCompare(b.cod));
            const efectivo = (c: any) => mapeoOverrides[c.cod] || { clase: c.clase, destino: c.destino, nat: c.nat };
            const setOv = (cod: string, patch: any) => {
              const base = mapeoOverrides[cod] || (() => { const c = porCod.get(cod); return { clase: c.clase, destino: c.destino, nat: c.nat }; })();
              setMapeoOverrides(p => ({ ...p, [cod]: { ...base, ...patch } }));
            };
            const quitarOv = (cod: string) => setMapeoOverrides(p => { const n = { ...p }; delete n[cod]; return n; });
            const CLASES = ['CANAL', 'INFO', 'RUBRO', 'IGNORAR'];
            const NATS = ['OP-ING', 'OP-EGR', 'NOOP-ING', 'INV', 'FIN', ''];
            const nOverrides = Object.keys(mapeoOverrides).length;
            return (
              <div className="bg-bg-sidebar border border-border-dim rounded-xl overflow-hidden">
                <div className="px-4 py-3 border-b border-border-dim flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <SlidersHorizontal size={15} className="text-brand-500" />
                    <h3 className="text-[12px] font-black uppercase tracking-widest text-text-main">Mapeo de Cuentas {nOverrides > 0 && <span className="text-brand-500">({nOverrides} reclasificadas)</span>}</h3>
                  </div>
                  <button onClick={guardarMapeo} disabled={savingMapeo || isReadOnly}
                    className={cn("flex items-center gap-1.5 bg-brand-500 text-white px-3 py-1.5 rounded text-[10px] font-black uppercase tracking-widest hover:bg-brand-600 transition-all", (savingMapeo || isReadOnly) && "opacity-50 pointer-events-none")}>
                    {savingMapeo ? <Loader2 size={13} className="animate-spin" /> : null} Guardar mapeo
                  </button>
                </div>
                <p className="px-4 pt-3 text-[10px] text-text-dim font-bold leading-relaxed">
                  Cómo imputa cada cuenta contable al flujo. Cambiá la <b>clasificación</b>, el <b>destino</b> (nombre del rubro/medio)
                  o la <b>naturaleza</b> si el automático se equivoca. Después de guardar, <b>volvé a importar el mes</b> para aplicar.
                </p>
                <div className="px-4 pt-3">
                  <input type="text" value={mapeoSearch} onChange={e => setMapeoSearch(e.target.value)}
                    placeholder="Buscar por código o descripción…"
                    className="w-full sm:w-80 bg-bg-card border border-border-dim rounded px-3 py-2 text-[11px] text-text-main focus:border-brand-500 outline-none" />
                </div>
                <div className="overflow-x-auto p-4">
                  <table className="w-full text-[11px]">
                    <thead>
                      <tr className="text-text-dim uppercase tracking-wider text-[9px] font-black border-b border-border-dim">
                        <th className="text-left py-2 pr-2">Código</th>
                        <th className="text-left py-2 px-2">Descripción (TANGO)</th>
                        <th className="text-left py-2 px-2">Clasificación</th>
                        <th className="text-left py-2 px-2">Destino (rubro / medio)</th>
                        <th className="text-left py-2 px-2">Naturaleza</th>
                        <th className="py-2 pl-2"></th>
                      </tr>
                    </thead>
                    <tbody>
                      {lista.map(c => {
                        const ef = efectivo(c);
                        const tieneOv = !!mapeoOverrides[c.cod];
                        return (
                          <tr key={c.cod} className={cn("border-b border-border-dim/40", tieneOv && "bg-brand-500/5")}>
                            <td className="py-1.5 pr-2 font-mono font-bold text-text-main whitespace-nowrap">{c.cod}{tieneOv && <span className="ml-1 text-brand-500" title="Reclasificada">●</span>}</td>
                            <td className="py-1.5 px-2 text-text-dim">{c.desc}</td>
                            <td className="py-1 px-2">
                              <select disabled={isReadOnly} value={ef.clase} onChange={e => setOv(c.cod, { clase: e.target.value })}
                                className="bg-bg-card border border-border-dim rounded px-1.5 py-1 text-text-main focus:border-brand-500 outline-none">
                                {CLASES.map(x => <option key={x} value={x}>{x}</option>)}
                              </select>
                            </td>
                            <td className="py-1 px-2">
                              <input type="text" disabled={isReadOnly} value={ef.destino} onChange={e => setOv(c.cod, { destino: e.target.value })}
                                className="w-48 bg-bg-card border border-border-dim rounded px-2 py-1 text-text-main focus:border-brand-500 outline-none" />
                            </td>
                            <td className="py-1 px-2">
                              <select disabled={isReadOnly} value={ef.nat} onChange={e => setOv(c.cod, { nat: e.target.value })}
                                className="bg-bg-card border border-border-dim rounded px-1.5 py-1 text-text-main focus:border-brand-500 outline-none">
                                {NATS.map(x => <option key={x} value={x}>{x || '—'}</option>)}
                              </select>
                            </td>
                            <td className="py-1 pl-2 text-right">
                              {tieneOv && !isReadOnly && (
                                <button onClick={() => quitarOv(c.cod)} title="Revertir al automático"
                                  className="text-text-dim hover:text-red-500 transition-colors"><RotateCcw size={13} /></button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  {lista.length === 0 && <p className="text-center text-[11px] text-text-dim py-6">Sin resultados.</p>}
                </div>
              </div>
            );
          })()}

        </>
      )}
    </motion.div>
  );
}

// ===== Pestaña de Análisis =====
function AnalysisTab({ allData, currentMonth, monthLabel, monthShort }: {
  allData: MonthData[]; currentMonth: MonthData;
  monthLabel: (m: string) => string; monthShort: (m: string) => string;
}) {
  if (!allData || allData.length === 0) {
    return <div className="py-12 flex justify-center"><Loader2 size={22} className="animate-spin text-brand-500" /></div>;
  }

  // Vista del gráfico de saldo día a día
  const [vistaGrafico, setVistaGrafico] = useState<'ingvsegr' | 'dispvsegr' | 'acumulado'>('acumulado');

  // 1) Serie día a día del mes actual
  const serieDiaria = (() => {
    const md = currentMonth;
    const dias = md.dias || [];
    const acumPorDia = md.resumen?.['acumulado'] as Record<number, number> | undefined;
    const saldoInicialTotal = md.resumenTotales?.['saldo inicial'] || 0;
    let ingAcum = 0;
    return dias.map(d => {
      // Ingresos y egresos del día (sumando secciones)
      let ingDia = 0, egrDia = 0;
      md.secciones.forEach(s => {
        if (esSaldoInicial(s)) return;
        const v = seccionDia(s, d);
        if (esSeccionIngreso(s)) ingDia += v; else egrDia += Math.abs(v);
      });
      ingAcum += ingDia;
      return {
        dia: d,
        ingresos: ingDia,
        egresos: egrDia,
        disponible: saldoInicialTotal + ingAcum, // saldo inicial + ingresos acumulados
        acumulado: acumPorDia?.[d] ?? 0,
      };
    });
  })();

  // Cuentas que se pueden marcar/desmarcar para el punto de equilibrio.
  // Son todas las cuentas (rubros) de las secciones de ingreso y egreso (no Saldo Inicial),
  // de todos los meses cargados. Por defecto todas INCLUIDAS (set de excluidas vacío).
  const cuentasMarcables = Array.from(new Set(
    allData.flatMap(md => md.secciones
      .filter(s => !esSaldoInicial(s))
      .flatMap(s => s.rubros.map(r => r.nombre))
    )
  ));
  const [cuentasExcluidas, setCuentasExcluidas] = useState<Set<string>>(new Set());
  const [mostrarSelectorPE, setMostrarSelectorPE] = useState(false);
  const toggleCuenta = (nombre: string) => {
    setCuentasExcluidas(prev => {
      const n = new Set(prev);
      if (n.has(nombre)) n.delete(nombre); else n.add(nombre);
      return n;
    });
  };

  // 1b) Punto de equilibrio del mes (respeta las cuentas excluidas)
  const puntoEquilibrio = (() => {
    const pe = puntoEquilibrioDeMes(currentMonth, cuentasExcluidas);
    if (!pe) return null;
    const totalDias = (currentMonth.dias || []).length || 1;
    const pctDelMes = pe.alcanzado ? Math.round((pe.dia! / totalDias) * 100) : 100;
    const faltante = pe.alcanzado ? 0 : Math.max(0, pe.egresosTotales - pe.ingresosTotales);
    return {
      alcanzado: pe.alcanzado, dia: pe.dia, ingresosAlCubrir: pe.egresosTotales,
      egresosTotales: pe.egresosTotales, ingresosTotales: pe.ingresosTotales, pctDelMes, faltante,
    };
  })();

  // 2) Por década del mes actual
  const decadas = porDecada(currentMonth);

  // 3) Comparación mes a mes: totales
  const compMeses = allData.map(md => {
    const ing = md.resumenTotales?.['total ingresos'] || 0;
    const egr = md.resumenTotales?.['total egresos'] || 0;
    return { mes: monthShort(md.month), ingresos: ing, egresos: egr, neto: ing - egr };
  });

  // 4) Comparación por rubro de EGRESO entre meses (secciones de egreso)
  const seccionesEgreso = Array.from(new Set(
    allData.flatMap(md => md.secciones.filter(s => !esSaldoInicial(s) && !esSeccionIngreso(s)).map(s => s.titulo))
  ));
  // Rubro elegido para ver su evolución mes a mes (por defecto el primero)
  const [rubroSel, setRubroSel] = useState<string>('');
  const rubroActivo = rubroSel && seccionesEgreso.includes(rubroSel) ? rubroSel : (seccionesEgreso[0] || '');
  // Evolución del rubro elegido: un punto por mes
  const evolucionRubro = allData.map(md => {
    const s = md.secciones.find(x => x.titulo === rubroActivo);
    return { mes: monthShort(md.month), monto: s ? Math.abs(s.total) : 0 };
  });

  // KPIs
  const peorTramo = decadas.reduce((min, t) => t.neto < min.neto ? t : min, decadas[0]);
  const mejorMes = compMeses.reduce((max, m) => m.neto > max.neto ? m : max, compMeses[0]);
  const peorMes = compMeses.reduce((min, m) => m.neto < min.neto ? m : min, compMeses[0]);

  // Análisis de Inversiones del mes actual: total + cada cuenta con su monto,
  // % sobre el total de inversiones y % sobre el total de ingresos del mes.
  const inversionesMesActual = (() => {
    const sec = inversionesDeMes(currentMonth);
    if (!sec) return null;
    const totalInv = Math.abs(sec.total) || sec.rubros.reduce((a, r) => a + Math.abs(r.total), 0);
    const ingresosMes = currentMonth.resumenTotales?.['total ingresos'] || 0;
    const cuentas = sec.rubros
      .map(r => {
        const monto = Math.abs(r.total);
        return {
          nombre: r.nombre,
          monto,
          pctSobreInv: totalInv > 0 ? (monto / totalInv) * 100 : 0,
          pctSobreIng: ingresosMes > 0 ? (monto / ingresosMes) * 100 : 0,
        };
      })
      .filter(c => c.monto !== 0)
      .sort((a, b) => b.monto - a.monto);
    return { titulo: sec.titulo, totalInv, ingresosMes, pctInvSobreIng: ingresosMes > 0 ? (totalInv / ingresosMes) * 100 : 0, cuentas };
  })();

  // Para el consolidado: todas las cuentas de inversiones que existen en cualquier mes
  const cuentasInvConsolidado = Array.from(new Set(
    allData.flatMap(md => { const s = inversionesDeMes(md); return s ? s.rubros.map(r => r.nombre) : []; })
  ));

  // Modo Consolidado: ver todos los meses en columnas, lado a lado
  const [consolidado, setConsolidado] = useState(false);
  const datosConsolidados = allData.map(md => {
    const ing = md.resumenTotales?.['total ingresos'] || 0;
    const egr = md.resumenTotales?.['total egresos'] || 0;
    const acum = md.resumenTotales?.['acumulado'] || 0;
    const tramos = porDecada(md);
    const pe = puntoEquilibrioDeMes(md, cuentasExcluidas);
    const fl = flujosDeMes(md);
    return {
      month: md.month,
      mesLabel: monthLabel(md.month),
      ingresos: ing,
      egresos: egr,
      neto: ing - egr,
      operativo: fl.operativo,
      noOperativo: fl.noOperativo,
      acumulado: acum,
      tramos,
      pe,
    };
  });

  const COLORS = ['#e31e24', '#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316'];

  // ===== Exportación a PDF para presentar a socios =====
  // Estilo de marca compartido con los demás PDF del sistema.
  const PDF_BRAND: [number, number, number] = [193, 18, 31];
  const PDF_DARK: [number, number, number] = [33, 37, 41];
  const PDF_GRAY: [number, number, number] = [110, 116, 122];
  const PDF_GREEN: [number, number, number] = [16, 120, 80];
  const PDF_RED: [number, number, number] = [190, 60, 60];
  const PDF_FONT = 'helvetica';

  // La fuente base (Helvetica/WinAnsi) no soporta em-dash ni otros simbolos: se limpian.
  const pdfTxt = (s: string) => String(s ?? '').replace(/—/g, '-').replace(/[^\x00-\xFF]/g, '').trim();
  // Importes sin el simbolo $ repetido en cada celda (va aclarado en el encabezado)
  const pdfNum = (n: number) => (n || 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  // Cabecera de marca comun a los dos informes. Devuelve la Y donde sigue el contenido.
  const pdfHeader = (doc: any, PW: number, M: number, titulo: string, subtitulo: string, derecha: string) => {
    doc.setFillColor(...PDF_BRAND); doc.rect(0, 0, PW, 30, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFont(PDF_FONT, 'bold'); doc.setFontSize(9); doc.text('GESTIÓN CRAFT', M, 12);
    doc.setFontSize(15); doc.text(titulo, M, 21);
    doc.setFont(PDF_FONT, 'normal'); doc.setFontSize(8); doc.text(subtitulo, M, 26.5);
    doc.setFont(PDF_FONT, 'bold'); doc.setFontSize(9); doc.text('INFORME PARA SOCIOS', PW - M, 12, { align: 'right' });
    doc.setFontSize(11); doc.text(derecha, PW - M, 18, { align: 'right' });
    doc.setFont(PDF_FONT, 'normal'); doc.setFontSize(8);
    doc.text(`Emitido el ${new Date().toLocaleDateString('es-AR')}`, PW - M, 24, { align: 'right' });
    return 40;
  };

  // Nota al pie del punto de equilibrio. Aclara de donde sale el numero (se recalcula
  // desde las cuentas, no es la fila "Total Egresos" de la planilla) y que cuentas se
  // dejaron afuera: sin eso el informe no es reproducible por quien lo lee.
  const pdfNotaEquilibrio = (doc: any, M: number, CW: number, y: number) => {
    const nombres = Array.from(cuentasExcluidas).map(pdfTxt).join(', ');
    const base = 'El punto de equilibrio se recalcula sumando las cuentas de ingreso y egreso del mes, '
      + 'por lo que puede no coincidir con la fila Total Egresos de la planilla importada.';
    const txtCompleto = cuentasExcluidas.size > 0
      ? `${base} Se excluyeron ${cuentasExcluidas.size} cuenta(s): ${nombres}.`
      : base;
    doc.setFont(PDF_FONT, 'italic'); doc.setFontSize(7.5); doc.setTextColor(...PDF_GRAY);
    const txt = doc.splitTextToSize(txtCompleto, CW);
    doc.text(txt, M, y);
    return y + txt.length * 3.6 + 3;
  };

  const pdfFooter = (doc: any, PW: number, PH: number, M: number, pie: string) => {
    const pc = doc.getNumberOfPages();
    for (let p = 1; p <= pc; p++) {
      doc.setPage(p);
      doc.setDrawColor(230, 231, 233); doc.setLineWidth(0.3); doc.line(M, PH - 12, PW - M, PH - 12);
      doc.setFont(PDF_FONT, 'normal'); doc.setFontSize(7); doc.setTextColor(...PDF_GRAY);
      doc.text(pie, M, PH - 8);
      doc.text(`Página ${p} de ${pc}`, PW - M, PH - 8, { align: 'right' });
    }
  };

  const baseTable = {
    styles: { fontSize: 8.5, cellPadding: 2.2, textColor: PDF_DARK as any, lineColor: [235, 236, 238] as any, lineWidth: 0.2 },
    headStyles: { fillColor: PDF_BRAND as any, textColor: [255, 255, 255] as any, fontStyle: 'bold' as const, fontSize: 8 },
    alternateRowStyles: { fillColor: [249, 250, 251] as any },
  };

  // ---- Informe del mes seleccionado ----
  const exportarPDFMes = () => {
    const PW = 210, PH = 297, M = 14, CW = PW - 2 * M;
    const doc = new jsPDF();
    let y = pdfHeader(doc, PW, M,
      'ANÁLISIS DE FLUJO DE CAJA',
      'Resumen del mes: equilibrio, tramos, movimiento diario e inversiones',
      pdfTxt(monthLabel(currentMonth.month)));

    // Titulares del mes
    const ingresosMes = currentMonth.resumenTotales?.['total ingresos'] || 0;
    const egresosMes = currentMonth.resumenTotales?.['total egresos'] || 0;
    const flMes = flujosDeMes(currentMonth);
    autoTable(doc, {
      head: [['Indicador', 'Valor']],
      body: [
        ['Total de ingresos del mes', `$${pdfNum(ingresosMes)}`],
        ['Total de egresos del mes', `$${pdfNum(egresosMes)}`],
        ['Flujo operativo (del negocio)', `$${pdfNum(flMes.operativo)}`],
        ['Flujo no operativo (inversion + financiacion)', `$${pdfNum(flMes.noOperativo)}`],
        ['Neto total del mes', `$${pdfNum(ingresosMes - egresosMes)}`],
        ['Acumulado', `$${pdfNum(currentMonth.resumenTotales?.['acumulado'] || 0)}`],
        ['Tramo más ajustado', `Días ${peorTramo.label} · $${pdfNum(peorTramo.neto)}`],
        ['Mejor mes de la serie (neto)', `${pdfTxt(mejorMes?.mes || '-')} · $${pdfNum(mejorMes?.neto || 0)}`],
        ['Peor mes de la serie (neto)', `${pdfTxt(peorMes?.mes || '-')} · $${pdfNum(peorMes?.neto || 0)}`],
      ],
      startY: y, margin: { left: M, right: M }, ...baseTable,
      columnStyles: { 0: { cellWidth: CW - 70 }, 1: { cellWidth: 70, halign: 'right', fontStyle: 'bold' } },
    });
    y = (doc as any).lastAutoTable.finalY + 8;

    // Desglose operativo vs no operativo del mes
    doc.setFont(PDF_FONT, 'bold'); doc.setFontSize(11); doc.setTextColor(...PDF_DARK);
    doc.text('Operativo vs No Operativo', M, y); y += 3;
    autoTable(doc, {
      head: [['Concepto', 'Monto']],
      body: [
        ['Ingresos operativos (ventas)', `$${pdfNum(flMes.ingOp)}`],
        ['Egresos operativos (gastos corrientes)', `$${pdfNum(flMes.egrOp)}`],
        ['= Flujo operativo', `$${pdfNum(flMes.operativo)}`],
        ['Ingresos no operativos (prestamos, aportes, extraordinarios)', `$${pdfNum(flMes.ingNoOp)}`],
        ['Egresos no operativos (inversion + financiacion)', `$${pdfNum(flMes.egrNoOp)}`],
        ['= Flujo no operativo', `$${pdfNum(flMes.noOperativo)}`],
      ],
      startY: y, margin: { left: M, right: M }, ...baseTable,
      columnStyles: { 0: { cellWidth: CW - 70 }, 1: { cellWidth: 70, halign: 'right', fontStyle: 'bold' } },
      didParseCell: (d: any) => { if (d.section === 'body' && String(d.row.raw?.[0] || '').startsWith('=')) { d.cell.styles.fontStyle = 'bold'; d.cell.styles.fillColor = [238, 242, 246]; } },
    });
    y = (doc as any).lastAutoTable.finalY + 8;

    // Punto de equilibrio
    doc.setFont(PDF_FONT, 'bold'); doc.setFontSize(11); doc.setTextColor(...PDF_DARK);
    doc.text('Punto de equilibrio', M, y); y += 3;
    if (puntoEquilibrio) {
      autoTable(doc, {
        head: [['Concepto', 'Valor']],
        body: [
          ['Estado', puntoEquilibrio.alcanzado
            ? `Alcanzado el día ${puntoEquilibrio.dia} (${puntoEquilibrio.pctDelMes}% del mes)`
            : 'No alcanzado en el mes'],
          ['Egresos totales a cubrir', `$${pdfNum(puntoEquilibrio.egresosTotales)}`],
          ['Ingresos totales del mes', `$${pdfNum(puntoEquilibrio.ingresosTotales)}`],
          [puntoEquilibrio.alcanzado ? 'Excedente sobre el equilibrio' : 'Faltante para el equilibrio',
            `$${pdfNum(puntoEquilibrio.alcanzado
              ? puntoEquilibrio.ingresosTotales - puntoEquilibrio.egresosTotales
              : puntoEquilibrio.faltante)}`],
        ],
        startY: y + 2, margin: { left: M, right: M }, ...baseTable,
        columnStyles: {
          0: { cellWidth: CW - 70 },
          1: { cellWidth: 70, halign: 'right', fontStyle: 'bold',
               textColor: (puntoEquilibrio.alcanzado ? PDF_GREEN : PDF_RED) as any },
        },
      });
      y = (doc as any).lastAutoTable.finalY + 4;
      y = pdfNotaEquilibrio(doc, M, CW, y);
      y += 4;
    } else {
      doc.setFont(PDF_FONT, 'normal'); doc.setFontSize(9); doc.setTextColor(...PDF_GRAY);
      doc.text('El mes no registra egresos, no aplica.', M, y + 6); y += 14;
    }

    // Tramos del mes
    if (y > PH - 60) { doc.addPage(); y = 20; }
    doc.setFont(PDF_FONT, 'bold'); doc.setFontSize(11); doc.setTextColor(...PDF_DARK);
    doc.text('Tramos del mes', M, y);
    autoTable(doc, {
      head: [['Tramo', 'Ingresos', 'Egresos', 'Neto']],
      body: decadas.map(t => [
        `Días ${t.label}${t.label === peorTramo.label ? ' (más ajustado)' : ''}`,
        `$${pdfNum(t.ingresos)}`, `$${pdfNum(t.egresos)}`, `$${pdfNum(t.neto)}`,
      ]),
      startY: y + 5, margin: { left: M, right: M }, ...baseTable,
      columnStyles: {
        1: { halign: 'right', textColor: PDF_GREEN as any },
        2: { halign: 'right', textColor: PDF_RED as any },
        3: { halign: 'right', fontStyle: 'bold' },
      },
    });
    y = (doc as any).lastAutoTable.finalY + 8;

    // Movimiento día a día
    if (y > PH - 60) { doc.addPage(); y = 20; }
    doc.setFont(PDF_FONT, 'bold'); doc.setFontSize(11); doc.setTextColor(...PDF_DARK);
    doc.text('Movimiento día a día', M, y);
    autoTable(doc, {
      head: [['Día', 'Ingresos', 'Egresos', 'Neto del día', 'Acumulado']],
      body: serieDiaria.map(d => [
        String(d.dia), `$${pdfNum(d.ingresos)}`, `$${pdfNum(d.egresos)}`,
        `$${pdfNum(d.ingresos - d.egresos)}`, `$${pdfNum(d.acumulado)}`,
      ]),
      startY: y + 5, margin: { left: M, right: M }, ...baseTable,
      styles: { ...baseTable.styles, fontSize: 7.5, cellPadding: 1.6 },
      columnStyles: {
        0: { cellWidth: 14, halign: 'center', fontStyle: 'bold' },
        1: { halign: 'right', textColor: PDF_GREEN as any },
        2: { halign: 'right', textColor: PDF_RED as any },
        3: { halign: 'right' },
        4: { halign: 'right', fontStyle: 'bold' },
      },
    });
    y = (doc as any).lastAutoTable.finalY + 8;

    // Inversiones del mes
    if (inversionesMesActual && inversionesMesActual.cuentas.length > 0) {
      if (y > PH - 60) { doc.addPage(); y = 20; }
      doc.setFont(PDF_FONT, 'bold'); doc.setFontSize(11); doc.setTextColor(...PDF_DARK);
      doc.text('Análisis de inversiones', M, y);
      doc.setFont(PDF_FONT, 'normal'); doc.setFontSize(8); doc.setTextColor(...PDF_GRAY);
      doc.text(
        `${pdfTxt(inversionesMesActual.titulo)} · Total $${pdfNum(inversionesMesActual.totalInv)} · ` +
        `${inversionesMesActual.pctInvSobreIng.toFixed(1)}% de los ingresos del mes`,
        M, y + 5);
      autoTable(doc, {
        head: [['Cuenta', 'Monto', '% s/ Inversiones', '% s/ Ingresos']],
        body: inversionesMesActual.cuentas.map(c => [
          pdfTxt(c.nombre), `$${pdfNum(c.monto)}`,
          `${c.pctSobreInv.toFixed(1)}%`, `${c.pctSobreIng.toFixed(1)}%`,
        ]),
        startY: y + 9, margin: { left: M, right: M }, ...baseTable,
        columnStyles: {
          1: { halign: 'right', fontStyle: 'bold' },
          2: { halign: 'right' },
          3: { halign: 'right' },
        },
      });
    }

    pdfFooter(doc, PW, PH, M, pdfTxt(`Análisis de Flujo de Caja · ${monthLabel(currentMonth.month)} · Informe para socios`));
    doc.save(`analisis_flujo_caja_${currentMonth.month}.pdf`);
  };

  // ---- Informe consolidado: todos los meses lado a lado ----
  const exportarPDFConsolidado = () => {
    const PW = 297, PH = 210, M = 14, CW = PW - 2 * M; // horizontal: los meses van en columnas
    const doc = new jsPDF('l');
    const meses = datosConsolidados;
    const rango = meses.length
      ? `${pdfTxt(meses[0].mesLabel)} - ${pdfTxt(meses[meses.length - 1].mesLabel)}`
      : '';
    let y = pdfHeader(doc, PW, M,
      'ANÁLISIS CONSOLIDADO DE FLUJO DE CAJA',
      'Todos los meses cargados, lado a lado',
      rango);

    // Con muchos meses las columnas se achican: se baja el cuerpo de letra y, a partir de
    // 7 meses, se redondea a pesos. Con 12 columnas los centavos no entran y para una
    // comparativa no aportan; se aclara al pie para que el redondeo no pase inadvertido.
    const n = meses.length;
    const fs = n <= 6 ? 8 : n <= 9 ? 7 : 6;
    const redondear = n > 6;
    const num = (v: number) => redondear
      ? `$${Math.round(v || 0).toLocaleString('es-AR')}`
      : `$${pdfNum(v)}`;
    const labelW = 46;
    const totCol = meses.length + 1; // índice de la columna Total
    const cols: any = { 0: { cellWidth: labelW, fontStyle: 'bold', halign: 'left' } };
    meses.forEach((_, i) => { cols[i + 1] = { halign: 'right' }; });
    cols[totCol] = { halign: 'right', fontStyle: 'bold', fillColor: [238, 240, 244] };

    // Totales del período (donde corresponde: Acumulado = último acumulado; Punto de Eq. = —)
    const sumM = (f: (m: any) => number) => meses.reduce((a, m) => a + f(m), 0);
    const ultAcum = meses.length ? meses[meses.length - 1].acumulado : 0;

    autoTable(doc, {
      head: [['Indicador', ...meses.map(m => pdfTxt(m.mesLabel)), 'Total período']],
      body: [
        ['Total Ingresos', ...meses.map(m => num(m.ingresos)), num(sumM(m => m.ingresos))],
        ['Total Egresos', ...meses.map(m => num(m.egresos)), num(sumM(m => m.egresos))],
        ['Neto del Mes', ...meses.map(m => num(m.neto)), num(sumM(m => m.neto))],
        ['Flujo Operativo', ...meses.map(m => num(m.operativo)), num(sumM(m => m.operativo))],
        ['Flujo No Operativo', ...meses.map(m => num(m.noOperativo)), num(sumM(m => m.noOperativo))],
        ['Acumulado', ...meses.map(m => num(m.acumulado)), num(ultAcum)],
        ['Punto de Equilibrio', ...meses.map(m => m.pe?.alcanzado ? `Día ${m.pe.dia}` : 'No alcanzado'), '—'],
        ['Tramo 1 a 10 (neto)', ...meses.map(m => num(m.tramos[0].neto)), num(sumM(m => m.tramos[0].neto))],
        ['Tramo 11 a 20 (neto)', ...meses.map(m => num(m.tramos[1].neto)), num(sumM(m => m.tramos[1].neto))],
        ['Tramo 21 a fin (neto)', ...meses.map(m => num(m.tramos[2].neto)), num(sumM(m => m.tramos[2].neto))],
        ['Suma de Tramos (= Neto)', ...meses.map(m => num(m.tramos.reduce((a, t) => a + t.neto, 0))), num(sumM(m => m.tramos.reduce((a: number, t: any) => a + t.neto, 0)))],
      ],
      startY: y, margin: { left: M, right: M }, ...baseTable,
      styles: { ...baseTable.styles, fontSize: fs, cellPadding: 1.8 },
      headStyles: { ...baseTable.headStyles, fontSize: fs },
      columnStyles: cols,
      didParseCell: (d: any) => {
        if (d.section !== 'body' || d.column.index === 0) return;
        if (String(d.cell.raw) === '—') { d.cell.styles.textColor = PDF_GRAY; return; }
        const fila = d.row.index;
        if (fila === 0) d.cell.styles.textColor = PDF_GREEN;      // ingresos
        else if (fila === 1) d.cell.styles.textColor = PDF_RED;   // egresos
        else if (fila === 2 || fila === 8) {                       // neto y suma de tramos
          const neg = String(d.cell.raw).includes('-');
          d.cell.styles.textColor = neg ? PDF_RED : PDF_GREEN;
          d.cell.styles.fontStyle = 'bold';
        } else if (fila === 4) {                                   // punto de equilibrio
          d.cell.styles.textColor = String(d.cell.raw).startsWith('Día') ? PDF_GREEN : PDF_RED;
        }
      },
    });
    y = (doc as any).lastAutoTable.finalY + 5;
    y = pdfNotaEquilibrio(doc, M, CW, y);
    if (redondear) {
      doc.setFont(PDF_FONT, 'italic'); doc.setFontSize(7.5); doc.setTextColor(...PDF_GRAY);
      doc.text(`Importes redondeados a pesos: con ${n} meses en columnas los centavos no entran.`, M, y);
      y += 4;
    }
    y += 4;

    // Inversiones por cuenta, mes a mes
    if (cuentasInvConsolidado.length > 0) {
      if (y > PH - 50) { doc.addPage(); y = 20; }
      doc.setFont(PDF_FONT, 'bold'); doc.setFontSize(11); doc.setTextColor(...PDF_DARK);
      doc.text('Inversiones por cuenta', M, y);

      const montoCuentaMes = (md: any, nombre: string) => { const sec = inversionesDeMes(md); const r = sec?.rubros.find((x: any) => x.nombre === nombre); return r ? Math.abs(r.total) : 0; };
      const totalMes = (md: any) => { const sec = inversionesDeMes(md); return sec ? (Math.abs(sec.total) || sec.rubros.reduce((a: number, r: any) => a + Math.abs(r.total), 0)) : 0; };
      const totInvPeriodo = allData.reduce((a, md) => a + totalMes(md), 0);
      const totIngPeriodo = meses.reduce((a, m) => a + m.ingresos, 0);

      const filas = cuentasInvConsolidado.map(nombre => {
        const totCuenta = allData.reduce((a, md) => a + montoCuentaMes(md, nombre), 0);
        return [
          pdfTxt(nombre),
          ...allData.map(md => { const monto = montoCuentaMes(md, nombre); return monto > 0 ? num(monto) : '-'; }),
          totCuenta > 0 ? num(totCuenta) : '-',
        ];
      });
      filas.push([
        'TOTAL INVERSIONES',
        ...allData.map(md => num(totalMes(md))),
        num(totInvPeriodo),
      ]);
      filas.push([
        '% SOBRE INGRESOS',
        ...meses.map(m => { const md = allData.find(x => x.month === m.month); const tot = md ? totalMes(md) : 0; return `${(m.ingresos > 0 ? (tot / m.ingresos) * 100 : 0).toFixed(1)}%`; }),
        `${(totIngPeriodo > 0 ? (totInvPeriodo / totIngPeriodo) * 100 : 0).toFixed(1)}%`,
      ]);

      autoTable(doc, {
        head: [['Cuenta', ...meses.map(m => pdfTxt(m.mesLabel)), 'Total período']],
        body: filas,
        startY: y + 5, margin: { left: M, right: M }, ...baseTable,
        styles: { ...baseTable.styles, fontSize: fs, cellPadding: 1.8 },
        headStyles: { ...baseTable.headStyles, fontSize: fs },
        columnStyles: cols,
        didParseCell: (d: any) => {
          if (d.section === 'body' && (d.row.index >= filas.length - 2 || d.column.index === totCol)) d.cell.styles.fontStyle = 'bold';
        },
      });
    }

    pdfFooter(doc, PW, PH, M, pdfTxt(`Análisis Consolidado de Flujo de Caja · ${rango} · Informe para socios`));
    doc.save(`analisis_flujo_caja_consolidado_${meses[0]?.month || ''}_a_${meses[meses.length - 1]?.month || ''}.pdf`);
  };

  return (
    <div className="space-y-6">
      {/* Toggle: análisis por mes vs consolidado + export del informe para socios */}
      <div className="flex flex-wrap items-center justify-between gap-3">
      {allData.length > 1 ? (
        <div className="flex gap-1 bg-bg-accent/40 rounded-lg p-1 w-fit">
          <button onClick={() => setConsolidado(false)}
            className={cn("flex items-center gap-1.5 px-4 py-2 rounded text-[10px] font-black uppercase tracking-widest transition-all",
              !consolidado ? "bg-brand-500 text-white" : "text-text-dim hover:text-text-main")}>
            <Calendar size={13} /> Por Mes
          </button>
          <button onClick={() => setConsolidado(true)}
            className={cn("flex items-center gap-1.5 px-4 py-2 rounded text-[10px] font-black uppercase tracking-widest transition-all",
              consolidado ? "bg-brand-500 text-white" : "text-text-dim hover:text-text-main")}>
            <BarChart3 size={13} /> Consolidado
          </button>
        </div>
      ) : <div />}

        <button onClick={consolidado ? exportarPDFConsolidado : exportarPDFMes}
          className="flex items-center gap-1.5 bg-brand-500/10 border border-brand-500/25 text-brand-500 px-3.5 py-2 rounded text-[10px] font-black uppercase tracking-widest hover:bg-brand-500 hover:text-white transition-all"
          title={consolidado
            ? 'Descargar el consolidado de todos los meses en PDF para presentar a socios'
            : 'Descargar el análisis de este mes en PDF para presentar a socios'}>
          <Download size={14} /> Exportar PDF {consolidado ? 'Consolidado' : 'del Mes'}
        </button>
      </div>

      {/* Selector de cuentas para el Punto de Equilibrio */}
      <div className="bg-bg-sidebar border border-border-dim rounded-xl p-4">
        <button onClick={() => setMostrarSelectorPE(!mostrarSelectorPE)} className="w-full flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Target size={13} className="text-brand-500" />
            <span className="text-[10px] font-black uppercase text-text-main tracking-widest">Cuentas incluidas en el Punto de Equilibrio</span>
          </div>
          <div className="flex items-center gap-2">
            {cuentasExcluidas.size > 0 && <span className="text-[8px] font-black uppercase text-amber-500 bg-amber-500/10 px-2 py-0.5 rounded">{cuentasExcluidas.size} excluida{cuentasExcluidas.size > 1 ? 's' : ''}</span>}
            <span className="text-text-dim text-[12px]">{mostrarSelectorPE ? '▾' : '▸'}</span>
          </div>
        </button>
        {mostrarSelectorPE && (
          <div className="mt-3 pt-3 border-t border-border-dim/40">
            <div className="flex items-center justify-between mb-3">
              <p className="text-[9px] text-text-dim font-bold uppercase tracking-widest opacity-70">Desmarcá las cuentas que no querés contar (ej: dividendos, cuotas de préstamos)</p>
              <div className="flex gap-2 shrink-0">
                <button onClick={() => setCuentasExcluidas(new Set())} className="text-[8px] font-black uppercase tracking-widest text-emerald-500 hover:underline">Marcar todas</button>
                <button onClick={() => setCuentasExcluidas(new Set(cuentasMarcables))} className="text-[8px] font-black uppercase tracking-widest text-red-500 hover:underline">Desmarcar todas</button>
              </div>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-1.5 max-h-64 overflow-y-auto">
              {cuentasMarcables.map(nombre => {
                const incluida = !cuentasExcluidas.has(nombre);
                return (
                  <button key={nombre} onClick={() => toggleCuenta(nombre)}
                    className={cn("flex items-center gap-2 px-2.5 py-1.5 rounded text-left transition-all border", incluida ? "bg-bg-accent/30 border-border-dim/50" : "bg-bg-card/30 border-border-dim/30 opacity-50")}>
                    <span className={cn("w-3.5 h-3.5 rounded shrink-0 flex items-center justify-center text-[9px] font-black", incluida ? "bg-emerald-500 text-white" : "bg-transparent border border-text-dim/40")}>{incluida ? '✓' : ''}</span>
                    <span className={cn("text-[9px] font-bold truncate", incluida ? "text-text-main" : "text-text-dim line-through")}>{nombre}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {consolidado ? (
        /* ===== Vista Consolidada: todos los meses en columnas ===== */
        <>
        <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 overflow-x-auto">
          <h3 className="text-[11px] font-black uppercase text-text-main tracking-widest mb-1">Comparativa de meses</h3>
          <p className="text-[9px] text-text-dim font-bold uppercase tracking-widest mb-4 opacity-70">Todos los meses cargados, lado a lado</p>
          <table className="w-full text-[11px] border-collapse">
            <thead>
              <tr className="border-b-2 border-border-dim">
                <th className="text-left py-2 px-2 text-[8px] font-black uppercase tracking-widest text-text-dim sticky left-0 bg-bg-sidebar">Indicador</th>
                {datosConsolidados.map(m => (
                  <th key={m.month} className="text-right py-2 px-3 text-[9px] font-black uppercase tracking-widest text-text-main whitespace-nowrap">{m.mesLabel}</th>
                ))}
                <th className="text-right py-2 px-3 text-[9px] font-black uppercase tracking-widest text-brand-500 whitespace-nowrap bg-bg-accent/30">Total período</th>
              </tr>
            </thead>
            {(() => {
              const sumC = (f: (m: any) => number) => datosConsolidados.reduce((a, m) => a + f(m), 0);
              const totIng = sumC(m => m.ingresos), totEgr = sumC(m => m.egresos), totNet = sumC(m => m.neto);
              const totOp = sumC(m => m.operativo), totNoOp = sumC(m => m.noOperativo);
              const ultAcum = datosConsolidados.length ? datosConsolidados[datosConsolidados.length - 1].acumulado : 0;
              const totT = [0, 1, 2].map(i => sumC(m => m.tramos[i].neto));
              const totCell = "py-2 px-3 text-right font-mono font-black whitespace-nowrap bg-bg-accent/30";
              return (
            <tbody className="divide-y divide-border-dim/50">
              <tr>
                <td className="py-2 px-2 font-black uppercase text-[8px] tracking-widest text-emerald-500 sticky left-0 bg-bg-sidebar">Total Ingresos</td>
                {datosConsolidados.map(m => <td key={m.month} className="py-2 px-3 text-right font-mono font-black text-emerald-500 whitespace-nowrap">{fmt(m.ingresos)}</td>)}
                <td className={cn(totCell, "text-emerald-500")}>{fmt(totIng)}</td>
              </tr>
              <tr>
                <td className="py-2 px-2 font-black uppercase text-[8px] tracking-widest text-red-500 sticky left-0 bg-bg-sidebar">Total Egresos</td>
                {datosConsolidados.map(m => <td key={m.month} className="py-2 px-3 text-right font-mono font-black text-red-500 whitespace-nowrap">{fmt(m.egresos)}</td>)}
                <td className={cn(totCell, "text-red-500")}>{fmt(totEgr)}</td>
              </tr>
              <tr>
                <td className="py-2 px-2 font-black uppercase text-[8px] tracking-widest text-text-main sticky left-0 bg-bg-sidebar">Neto del Mes</td>
                {datosConsolidados.map(m => <td key={m.month} className={cn("py-2 px-3 text-right font-mono font-black whitespace-nowrap", m.neto >= 0 ? "text-emerald-500" : "text-red-500")}>{fmt(m.neto)}</td>)}
                <td className={cn(totCell, totNet >= 0 ? "text-emerald-500" : "text-red-500")}>{fmt(totNet)}</td>
              </tr>
              <tr>
                <td className="py-2 px-2 font-black uppercase text-[8px] tracking-widest text-text-dim sticky left-0 bg-bg-sidebar pl-4">Flujo Operativo</td>
                {datosConsolidados.map(m => <td key={m.month} className={cn("py-2 px-3 text-right font-mono font-black whitespace-nowrap", m.operativo >= 0 ? "text-emerald-500" : "text-red-500")}>{fmt(m.operativo)}</td>)}
                <td className={cn(totCell, totOp >= 0 ? "text-emerald-500" : "text-red-500")}>{fmt(totOp)}</td>
              </tr>
              <tr>
                <td className="py-2 px-2 font-black uppercase text-[8px] tracking-widest text-text-dim sticky left-0 bg-bg-sidebar pl-4">Flujo No Operativo</td>
                {datosConsolidados.map(m => <td key={m.month} className={cn("py-2 px-3 text-right font-mono font-black whitespace-nowrap", m.noOperativo >= 0 ? "text-emerald-500" : "text-red-500")}>{fmt(m.noOperativo)}</td>)}
                <td className={cn(totCell, totNoOp >= 0 ? "text-emerald-500" : "text-red-500")}>{fmt(totNoOp)}</td>
              </tr>
              <tr>
                <td className="py-2 px-2 font-black uppercase text-[8px] tracking-widest text-brand-500 sticky left-0 bg-bg-sidebar">Acumulado</td>
                {datosConsolidados.map(m => <td key={m.month} className="py-2 px-3 text-right font-mono font-black text-brand-500 whitespace-nowrap">{fmt(m.acumulado)}</td>)}
                <td className={cn(totCell, "text-brand-500")} title="Acumulado final del período">{fmt(ultAcum)}</td>
              </tr>
              <tr className="bg-bg-accent/20">
                <td className="py-2 px-2 font-black uppercase text-[8px] tracking-widest text-text-main sticky left-0 bg-bg-sidebar">Punto de Equilibrio</td>
                {datosConsolidados.map(m => (
                  <td key={m.month} className="py-2 px-3 text-right font-black whitespace-nowrap">
                    {m.pe?.alcanzado
                      ? <span className="text-emerald-500">Día {m.pe.dia}</span>
                      : <span className="text-red-500 text-[9px]">No alcanzado</span>}
                  </td>
                ))}
                <td className={cn(totCell, "text-text-dim")}>—</td>
              </tr>
              <tr>
                <td className="py-2 px-2 font-bold uppercase text-[8px] tracking-widest text-text-dim sticky left-0 bg-bg-sidebar pl-4">Tramo 1 a 10 (neto)</td>
                {datosConsolidados.map(m => { const t = m.tramos[0]; return <td key={m.month} className={cn("py-2 px-3 text-right font-mono font-bold text-[10px] whitespace-nowrap", t.neto >= 0 ? "text-emerald-500/80" : "text-red-500/80")}>{fmt(t.neto)}</td>; })}
                <td className={cn(totCell, "text-[10px]", totT[0] >= 0 ? "text-emerald-500/80" : "text-red-500/80")}>{fmt(totT[0])}</td>
              </tr>
              <tr>
                <td className="py-2 px-2 font-bold uppercase text-[8px] tracking-widest text-text-dim sticky left-0 bg-bg-sidebar pl-4">Tramo 11 a 20 (neto)</td>
                {datosConsolidados.map(m => { const t = m.tramos[1]; return <td key={m.month} className={cn("py-2 px-3 text-right font-mono font-bold text-[10px] whitespace-nowrap", t.neto >= 0 ? "text-emerald-500/80" : "text-red-500/80")}>{fmt(t.neto)}</td>; })}
                <td className={cn(totCell, "text-[10px]", totT[1] >= 0 ? "text-emerald-500/80" : "text-red-500/80")}>{fmt(totT[1])}</td>
              </tr>
              <tr>
                <td className="py-2 px-2 font-bold uppercase text-[8px] tracking-widest text-text-dim sticky left-0 bg-bg-sidebar pl-4">Tramo 21 a fin (neto)</td>
                {datosConsolidados.map(m => { const t = m.tramos[2]; return <td key={m.month} className={cn("py-2 px-3 text-right font-mono font-bold text-[10px] whitespace-nowrap", t.neto >= 0 ? "text-emerald-500/80" : "text-red-500/80")}>{fmt(t.neto)}</td>; })}
                <td className={cn(totCell, "text-[10px]", totT[2] >= 0 ? "text-emerald-500/80" : "text-red-500/80")}>{fmt(totT[2])}</td>
              </tr>
              <tr className="border-t border-border-dim bg-bg-accent/10">
                <td className="py-2 px-2 font-black uppercase text-[8px] tracking-widest text-text-main sticky left-0 bg-bg-sidebar">Suma de Tramos (= Neto)</td>
                {datosConsolidados.map(m => { const sumaTramos = m.tramos.reduce((a, t) => a + t.neto, 0); return <td key={m.month} className={cn("py-2 px-3 text-right font-mono font-black whitespace-nowrap", sumaTramos >= 0 ? "text-emerald-500" : "text-red-500")}>{fmt(sumaTramos)}</td>; })}
                <td className={cn(totCell, totNet >= 0 ? "text-emerald-500" : "text-red-500")}>{fmt(totNet)}</td>
              </tr>
            </tbody>
              );
            })()}
          </table>
        </div>

        {/* Consolidado de Inversiones: cada cuenta mes a mes */}
        {cuentasInvConsolidado.length > 0 && (
          <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5 overflow-x-auto">
            <h3 className="text-[11px] font-black uppercase text-text-main tracking-widest mb-1">Inversiones por cuenta · meses</h3>
            <p className="text-[9px] text-text-dim font-bold uppercase tracking-widest mb-4 opacity-70">Cada cuenta de inversiones, mes a mes</p>
            <table className="w-full text-[11px] border-collapse">
              <thead>
                <tr className="border-b-2 border-border-dim">
                  <th className="text-left py-2 px-2 text-[8px] font-black uppercase tracking-widest text-text-dim sticky left-0 bg-bg-sidebar">Cuenta</th>
                  {datosConsolidados.map(m => (
                    <th key={m.month} className="text-right py-2 px-3 text-[9px] font-black uppercase tracking-widest text-text-main whitespace-nowrap">{m.mesLabel}</th>
                  ))}
                  <th className="text-right py-2 px-3 text-[9px] font-black uppercase tracking-widest text-brand-500 whitespace-nowrap bg-bg-accent/30">Total período</th>
                </tr>
              </thead>
              {(() => {
                const totalMesInv = (md: any) => { const sec = inversionesDeMes(md); return sec ? (Math.abs(sec.total) || sec.rubros.reduce((a: number, r: any) => a + Math.abs(r.total), 0)) : 0; };
                const montoCuentaMes = (md: any, nombre: string) => { const sec = inversionesDeMes(md); const r = sec?.rubros.find((x: any) => x.nombre === nombre); return r ? Math.abs(r.total) : 0; };
                const totInvPeriodo = allData.reduce((a, md) => a + totalMesInv(md), 0);
                const totIngPeriodo = datosConsolidados.reduce((a, m) => a + m.ingresos, 0);
                return (<>
              <tbody className="divide-y divide-border-dim/50">
                {cuentasInvConsolidado.map(nombreCuenta => {
                  const totCuenta = allData.reduce((a, md) => a + montoCuentaMes(md, nombreCuenta), 0);
                  return (
                  <tr key={nombreCuenta} className="hover:bg-bg-accent/20">
                    <td className="py-2 px-2 font-bold text-text-main sticky left-0 bg-bg-sidebar whitespace-nowrap">{nombreCuenta}</td>
                    {allData.map(md => {
                      const monto = montoCuentaMes(md, nombreCuenta);
                      return <td key={md.month} className={cn("py-2 px-3 text-right font-mono font-bold whitespace-nowrap", monto > 0 ? "text-brand-500" : "text-text-dim/40")}>{monto > 0 ? fmt(monto) : '—'}</td>;
                    })}
                    <td className={cn("py-2 px-3 text-right font-mono font-black whitespace-nowrap bg-bg-accent/30", totCuenta > 0 ? "text-brand-500" : "text-text-dim/40")}>{totCuenta > 0 ? fmt(totCuenta) : '—'}</td>
                  </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-border-dim font-black">
                  <td className="py-2 px-2 uppercase text-[9px] tracking-widest text-text-main sticky left-0 bg-bg-sidebar">Total Inversiones</td>
                  {allData.map(md => <td key={md.month} className="py-2 px-3 text-right font-mono text-brand-500 whitespace-nowrap">{fmt(totalMesInv(md))}</td>)}
                  <td className="py-2 px-3 text-right font-mono text-brand-500 whitespace-nowrap bg-bg-accent/30">{fmt(totInvPeriodo)}</td>
                </tr>
                <tr className="font-bold">
                  <td className="py-2 px-2 uppercase text-[8px] tracking-widest text-text-dim sticky left-0 bg-bg-sidebar">% sobre Ingresos</td>
                  {datosConsolidados.map(m => {
                    const tot = totalMesInv(allData.find(md => md.month === m.month)!);
                    const pct = m.ingresos > 0 ? (tot / m.ingresos) * 100 : 0;
                    return <td key={m.month} className="py-2 px-3 text-right font-mono text-text-dim whitespace-nowrap">{pct.toFixed(1)}%</td>;
                  })}
                  <td className="py-2 px-3 text-right font-mono text-text-dim whitespace-nowrap bg-bg-accent/30">{(totIngPeriodo > 0 ? (totInvPeriodo / totIngPeriodo) * 100 : 0).toFixed(1)}%</td>
                </tr>
              </tfoot>
                </>);
              })()}
            </table>
          </div>
        )}
        </>
      ) : (
      <>
      {/* KPIs de análisis */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div className="bg-bg-sidebar border border-border-dim rounded-xl p-4">
          <div className="flex items-center gap-1.5 mb-1"><AlertTriangle size={12} className="text-amber-500" /><p className="text-[8px] font-black uppercase tracking-[0.2em] text-text-dim">Tramo más ajustado del mes</p></div>
          <p className="text-[14px] font-black text-text-main">Días {peorTramo.label}</p>
          <p className={cn("text-[12px] font-mono font-black", peorTramo.neto < 0 ? "text-red-500" : "text-emerald-500")}>{fmt(peorTramo.neto)}</p>
        </div>
        <div className="bg-bg-sidebar border border-border-dim rounded-xl p-4">
          <div className="flex items-center gap-1.5 mb-1"><ArrowUpRight size={12} className="text-emerald-500" /><p className="text-[8px] font-black uppercase tracking-[0.2em] text-text-dim">Mejor mes (neto)</p></div>
          <p className="text-[14px] font-black text-text-main">{mejorMes?.mes || '—'}</p>
          <p className="text-[12px] font-mono font-black text-emerald-500">{fmt(mejorMes?.neto || 0)}</p>
        </div>
        <div className="bg-bg-sidebar border border-border-dim rounded-xl p-4">
          <div className="flex items-center gap-1.5 mb-1"><ArrowDownRight size={12} className="text-red-500" /><p className="text-[8px] font-black uppercase tracking-[0.2em] text-text-dim">Peor mes (neto)</p></div>
          <p className="text-[14px] font-black text-text-main">{peorMes?.mes || '—'}</p>
          <p className="text-[12px] font-mono font-black text-red-500">{fmt(peorMes?.neto || 0)}</p>
        </div>
      </div>

      {/* Punto de Equilibrio del mes */}
      {puntoEquilibrio && (
        <div className={cn("rounded-xl p-5 border-2", puntoEquilibrio.alcanzado ? "border-emerald-500/40 bg-emerald-500/5" : "border-red-500/40 bg-red-500/5")}>
          <div className="flex items-center gap-1.5 mb-1">
            <Target size={13} className={puntoEquilibrio.alcanzado ? "text-emerald-500" : "text-red-500"} />
            <h3 className="text-[11px] font-black uppercase text-text-main tracking-widest">Punto de Equilibrio · {monthLabel(currentMonth.month)}</h3>
          </div>
          <p className="text-[9px] text-text-dim font-bold uppercase tracking-widest mb-4 opacity-70">Cuándo los ingresos del mes cubrieron los egresos totales</p>
          {puntoEquilibrio.alcanzado ? (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="bg-bg-accent/30 rounded-lg p-4">
                <p className="text-[8px] font-black uppercase tracking-[0.2em] text-text-dim mb-1">Se cubrió el día</p>
                <p className="text-[20px] font-black text-emerald-500">Día {puntoEquilibrio.dia}</p>
                <p className="text-[9px] font-bold text-text-dim mt-0.5">≈ {puntoEquilibrio.pctDelMes}% del mes transcurrido</p>
              </div>
              <div className="bg-bg-accent/30 rounded-lg p-4">
                <p className="text-[8px] font-black uppercase tracking-[0.2em] text-text-dim mb-1">Ingresos para cubrir</p>
                <p className="text-[15px] font-mono font-black text-text-main">{fmt(puntoEquilibrio.egresosTotales)}</p>
                <p className="text-[9px] font-bold text-text-dim mt-0.5">= total de egresos del mes</p>
              </div>
              <div className="bg-bg-accent/30 rounded-lg p-4">
                <p className="text-[8px] font-black uppercase tracking-[0.2em] text-text-dim mb-1">Ingresos del mes</p>
                <p className="text-[15px] font-mono font-black text-emerald-500">{fmt(puntoEquilibrio.ingresosTotales)}</p>
                <p className="text-[9px] font-bold text-text-dim mt-0.5">{fmt(puntoEquilibrio.ingresosTotales - puntoEquilibrio.egresosTotales)} por encima del equilibrio</p>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="bg-bg-accent/30 rounded-lg p-4">
                <p className="text-[8px] font-black uppercase tracking-[0.2em] text-text-dim mb-1">Estado</p>
                <p className="text-[16px] font-black text-red-500">No se alcanzó</p>
                <p className="text-[9px] font-bold text-text-dim mt-0.5">los ingresos no cubrieron los egresos</p>
              </div>
              <div className="bg-bg-accent/30 rounded-lg p-4">
                <p className="text-[8px] font-black uppercase tracking-[0.2em] text-text-dim mb-1">Egresos del mes</p>
                <p className="text-[15px] font-mono font-black text-text-main">{fmt(puntoEquilibrio.egresosTotales)}</p>
                <p className="text-[9px] font-bold text-text-dim mt-0.5">ingresos: {fmt(puntoEquilibrio.ingresosTotales)}</p>
              </div>
              <div className="bg-bg-accent/30 rounded-lg p-4">
                <p className="text-[8px] font-black uppercase tracking-[0.2em] text-text-dim mb-1">Faltaron</p>
                <p className="text-[15px] font-mono font-black text-red-500">{fmt(puntoEquilibrio.faltante)}</p>
                <p className="text-[9px] font-bold text-text-dim mt-0.5">de ingresos para llegar al equilibrio</p>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Detalle de los 3 tramos del mes (1-10, 11-20, 21-fin) */}
      <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5">
        <h3 className="text-[11px] font-black uppercase text-text-main tracking-widest mb-1">Tramos del mes · {monthLabel(currentMonth.month)}</h3>
        <p className="text-[9px] text-text-dim font-bold uppercase tracking-widest mb-4 opacity-70">Cómo se comporta la caja en cada parte del mes</p>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {decadas.map(t => {
            const esPeor = t.label === peorTramo.label;
            return (
              <div key={t.label} className={cn("rounded-lg border p-4", esPeor ? "border-red-500/40 bg-red-500/5" : "border-border-dim bg-bg-accent/20")}>
                <div className="flex items-center justify-between mb-2">
                  <p className="text-[10px] font-black uppercase tracking-widest text-text-main">Días {t.label}</p>
                  {esPeor && <span className="text-[7px] font-black uppercase px-2 py-0.5 rounded bg-red-500/15 text-red-500">Más ajustado</span>}
                </div>
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[9px] font-bold uppercase text-text-dim">Ingresos</span>
                    <span className="text-[11px] font-mono font-black text-emerald-500">{fmt(t.ingresos)}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-[9px] font-bold uppercase text-text-dim">Egresos</span>
                    <span className="text-[11px] font-mono font-black text-red-500">{fmt(t.egresos)}</span>
                  </div>
                  <div className="flex items-center justify-between pt-1 border-t border-border-dim/40">
                    <span className="text-[9px] font-black uppercase text-text-main">Neto</span>
                    <span className={cn("text-[12px] font-mono font-black", t.neto < 0 ? "text-red-500" : "text-emerald-500")}>{fmt(t.neto)}</span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Saldo / acumulado día a día */}
      <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5">
        <h3 className="text-[11px] font-black uppercase text-text-main tracking-widest mb-1">Movimiento día a día · {monthLabel(currentMonth.month)}</h3>
        <p className="text-[9px] text-text-dim font-bold uppercase tracking-widest mb-3 opacity-70">Elegí qué comparar a lo largo del mes</p>
        {/* Selector de vista */}
        <div className="flex flex-wrap gap-1.5 mb-4">
          {[
            { id: 'acumulado', label: 'Solo Acumulado' },
            { id: 'ingvsegr', label: 'Ingresos vs Egresos' },
            { id: 'dispvsegr', label: 'Disponible vs Egresos' },
          ].map(o => (
            <button key={o.id} onClick={() => setVistaGrafico(o.id as any)}
              className={cn("px-3 py-1.5 rounded text-[9px] font-black uppercase tracking-widest transition-all",
                vistaGrafico === o.id ? "bg-brand-500 text-white" : "bg-bg-accent text-text-dim hover:text-text-main")}>
              {o.label}
            </button>
          ))}
        </div>
        {vistaGrafico === 'dispvsegr' && (
          <p className="text-[8px] text-text-dim font-bold uppercase tracking-widest mb-2 opacity-60">Disponible = Saldo inicial + ingresos acumulados</p>
        )}
        <div style={{ width: '100%', height: 280 }}>
          <ResponsiveContainer>
            <LineChart data={serieDiaria}>
              <CartesianGrid strokeDasharray="3 3" stroke="#33333322" />
              <XAxis dataKey="dia" tick={{ fontSize: 10 }} />
              <YAxis tickFormatter={fmtShort} tick={{ fontSize: 10 }} width={60} />
              <Tooltip formatter={(v: any) => fmt(v)} labelFormatter={(l) => `Día ${l}`} />
              <Legend wrapperStyle={{ fontSize: 11 }} />
              {vistaGrafico === 'acumulado' && (
                <Line type="monotone" dataKey="acumulado" name="Acumulado" stroke="#e31e24" strokeWidth={2} dot={false} />
              )}
              {vistaGrafico === 'ingvsegr' && (<>
                <Line type="monotone" dataKey="ingresos" name="Ingresos del día" stroke="#10b981" strokeWidth={2} dot={false} />
                <Line type="monotone" dataKey="egresos" name="Egresos del día" stroke="#e31e24" strokeWidth={2} dot={false} />
              </>)}
              {vistaGrafico === 'dispvsegr' && (<>
                <Line type="monotone" dataKey="disponible" name="Disponible (saldo+ingresos)" stroke="#3b82f6" strokeWidth={2} dot={false} />
                <Line type="monotone" dataKey="egresos" name="Egresos del día" stroke="#e31e24" strokeWidth={2} dot={false} />
              </>)}
            </LineChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Ingresos vs egresos por década */}
      <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5">
        <h3 className="text-[11px] font-black uppercase text-text-main tracking-widest mb-1">Ingresos vs Egresos por tramo del mes</h3>
        <p className="text-[9px] text-text-dim font-bold uppercase tracking-widest mb-4 opacity-70">Detectá en qué parte del mes se ajusta la caja</p>
        <div style={{ width: '100%', height: 280 }}>
          <ResponsiveContainer>
            <ComposedChart data={decadas}>
              <CartesianGrid strokeDasharray="3 3" stroke="#33333322" />
              <XAxis dataKey="label" tick={{ fontSize: 10 }} />
              <YAxis tickFormatter={fmtShort} tick={{ fontSize: 10 }} width={60} />
              <Tooltip formatter={(v: any) => fmt(v)} />
              <Legend wrapperStyle={{ fontSize: 11 }} />
              <Bar dataKey="ingresos" name="Ingresos" fill="#10b981" radius={[4, 4, 0, 0]} />
              <Bar dataKey="egresos" name="Egresos" fill="#e31e24" radius={[4, 4, 0, 0]} />
              <Line type="monotone" dataKey="neto" name="Neto" stroke="#f59e0b" strokeWidth={2} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Análisis de Inversiones del mes */}
      {inversionesMesActual && inversionesMesActual.cuentas.length > 0 && (
        <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5">
          <h3 className="text-[11px] font-black uppercase text-text-main tracking-widest mb-1">Análisis de Inversiones · {monthLabel(currentMonth.month)}</h3>
          <p className="text-[9px] text-text-dim font-bold uppercase tracking-widest mb-4 opacity-70">{inversionesMesActual.titulo} · detalle por cuenta</p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-4">
            <div className="bg-bg-accent/30 rounded-lg p-4">
              <p className="text-[8px] font-black uppercase tracking-[0.2em] text-text-dim mb-1">Total Invertido en el mes</p>
              <p className="text-[18px] font-mono font-black text-brand-500">{fmt(inversionesMesActual.totalInv)}</p>
            </div>
            <div className="bg-bg-accent/30 rounded-lg p-4">
              <p className="text-[8px] font-black uppercase tracking-[0.2em] text-text-dim mb-1">% sobre Ingresos del mes</p>
              <p className="text-[18px] font-mono font-black text-text-main">{inversionesMesActual.pctInvSobreIng.toFixed(1)}%</p>
              <p className="text-[9px] font-bold text-text-dim mt-0.5">de {fmt(inversionesMesActual.ingresosMes)} de ingresos</p>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-[11px] border-collapse">
              <thead>
                <tr className="border-b-2 border-border-dim">
                  <th className="text-left py-2 px-2 text-[8px] font-black uppercase tracking-widest text-text-dim">Cuenta</th>
                  <th className="text-right py-2 px-3 text-[8px] font-black uppercase tracking-widest text-text-dim whitespace-nowrap">Monto</th>
                  <th className="text-right py-2 px-3 text-[8px] font-black uppercase tracking-widest text-text-dim whitespace-nowrap">% s/ Inversiones</th>
                  <th className="text-right py-2 px-3 text-[8px] font-black uppercase tracking-widest text-text-dim whitespace-nowrap">% s/ Ingresos</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-dim/50">
                {inversionesMesActual.cuentas.map(c => (
                  <tr key={c.nombre} className="hover:bg-bg-accent/20">
                    <td className="py-2 px-2 font-bold text-text-main">{c.nombre}</td>
                    <td className="py-2 px-3 text-right font-mono font-black text-brand-500 whitespace-nowrap">{fmt(c.monto)}</td>
                    <td className="py-2 px-3 text-right font-mono font-bold text-text-main whitespace-nowrap">{c.pctSobreInv.toFixed(1)}%</td>
                    <td className="py-2 px-3 text-right font-mono font-bold text-text-dim whitespace-nowrap">{c.pctSobreIng.toFixed(1)}%</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-border-dim font-black">
                  <td className="py-2 px-2 uppercase text-[9px] tracking-widest text-text-main">Total</td>
                  <td className="py-2 px-3 text-right font-mono text-brand-500 whitespace-nowrap">{fmt(inversionesMesActual.totalInv)}</td>
                  <td className="py-2 px-3 text-right font-mono text-text-main whitespace-nowrap">100%</td>
                  <td className="py-2 px-3 text-right font-mono text-text-dim whitespace-nowrap">{inversionesMesActual.pctInvSobreIng.toFixed(1)}%</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      )}

      {/* Comparación mes a mes: totales */}
      {compMeses.length > 1 && (
        <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5">
          <h3 className="text-[11px] font-black uppercase text-text-main tracking-widest mb-4">Comparación mes a mes</h3>
          <div style={{ width: '100%', height: 300 }}>
            <ResponsiveContainer>
              <ComposedChart data={compMeses}>
                <CartesianGrid strokeDasharray="3 3" stroke="#33333322" />
                <XAxis dataKey="mes" tick={{ fontSize: 10 }} />
                <YAxis tickFormatter={fmtShort} tick={{ fontSize: 10 }} width={60} />
                <Tooltip formatter={(v: any) => fmt(v)} />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Bar dataKey="ingresos" name="Ingresos" fill="#10b981" radius={[4, 4, 0, 0]} />
                <Bar dataKey="egresos" name="Egresos" fill="#e31e24" radius={[4, 4, 0, 0]} />
                <Line type="monotone" dataKey="neto" name="Neto" stroke="#f59e0b" strokeWidth={2} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      {/* Evolución de un rubro de egreso elegido, mes a mes */}
      {seccionesEgreso.length > 0 && (
        <div className="bg-bg-sidebar border border-border-dim rounded-xl p-5">
          <h3 className="text-[11px] font-black uppercase text-text-main tracking-widest mb-1">Evolución de un rubro de egreso</h3>
          <p className="text-[9px] text-text-dim font-bold uppercase tracking-widest mb-4 opacity-70">Elegí un rubro y mirá cómo cambia mes a mes</p>
          {/* Botones para elegir el rubro */}
          <div className="flex flex-wrap gap-1.5 mb-5">
            {seccionesEgreso.map(r => (
              <button key={r} onClick={() => setRubroSel(r)}
                className={cn("px-3 py-1.5 rounded text-[9px] font-black uppercase tracking-widest transition-all",
                  rubroActivo === r ? "bg-brand-500 text-white" : "bg-bg-accent text-text-dim hover:text-text-main")}>
                {r}
              </button>
            ))}
          </div>
          <div style={{ width: '100%', height: 320 }}>
            <ResponsiveContainer>
              <BarChart data={evolucionRubro} margin={{ left: 10 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#33333322" />
                <XAxis dataKey="mes" tick={{ fontSize: 11 }} />
                <YAxis tickFormatter={fmtShort} tick={{ fontSize: 10 }} width={70} />
                <Tooltip formatter={(v: any) => fmt(v)} labelFormatter={(l) => `${rubroActivo} · ${l}`} />
                <Bar dataKey="monto" name={rubroActivo} fill="#e31e24" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}
      </>
      )}
    </div>
  );
}
