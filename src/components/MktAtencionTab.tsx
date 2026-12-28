/**
 * SPDX-License-Identifier: Apache-2.0
 * Informe de Atención al Cliente (Marketing · Informes).
 * Por semana del negocio y por sucursal, en 3 fuentes: Google, Pedidos Ya e Instagram.
 * Reseñas (cantidad, 5-3★ y 2-1★ con % automático) y comentarios/quejas.
 * Tabla: mkt_atencion_cliente (RLS desactivado). Único por (anio,mes,semana,fuente,branch_id).
 */
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Star, Save, Loader2, X, Maximize2, Download } from 'lucide-react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { cn } from '@/src/lib/utils';
import { supabase } from '../lib/supabase';
import { Branch } from '../types';

const SEM_RANGO = ['1-7', '8-14', '15-21', '22-fin'];
const MESES_PDF = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
type Row = { pedidos: number; cantidad: number; altas: number; bajas: number; comentarios: string };
type Fuente = { id: string; label: string; color: string; conEstrellas: boolean; conPedidos?: boolean };
// Desde este mes (inclusive), Pedidos Ya se carga SEPARADO por marca: Resto y Café.
// Los meses anteriores (ej. Septiembre) siguen unificados en la fuente 'pedidosya'.
const SPLIT_PY_FROM = '2026-10';
// Marca derivada del nombre de la sucursal del archivo de Pedidos Ya (igual criterio
// que el módulo Pedidos Ya): si el nombre contiene "café/cafe" → Craft Café, si no → Craft.
const deriveMarca = (sucursal: string): 'Craft' | 'Craft Café' => /caf[eé]/i.test(sucursal || '') ? 'Craft Café' : 'Craft';
// Clave de LOCAL para cruzar el nombre que trae Pedidos Ya con la sucursal de la app,
// ignorando "craft", "café/cafe", acentos, espacios y signos (ambas marcas comparten local).
const normLoc = (s: string) => String(s || '').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/CAFE/g, '').replace(/CRAFT/g, '').replace(/[^A-Z0-9]/g, '');
// Algunos locales de Pedidos Ya se llaman distinto a la sucursal de la app.
// Este alias cruza esos nombres con la sucursal correcta (clave ya normalizada con normLoc).
const LOC_ALIAS: Record<string, string> = {
  AVENIDAPERON: 'PERON',
  AVPERON: 'PERON',
  PLAZASANMARTIN: 'BARRIOSUR',
};
// Clave de local tolerante a alias y a nombres contenidos (ej. "Avenida Perón" ⊇ "Perón").
const canonKey = (s: string) => { const n = normLoc(s); return LOC_ALIAS[n] || n; };

export default function MktAtencionTab({ branches, month, isReadOnly = false }: { branches: Branch[]; month: string; isReadOnly?: boolean }) {
  const [anio, mes] = month.split('-').map(Number);
  const operative = useMemo(() => branches.filter(b => b.id !== 'all' && b.id !== 'virtual' && !/almac/i.test(b.name)), [branches]);
  // Fuentes a mostrar según el mes: Pedidos Ya unificado (meses viejos) o separado Resto/Café.
  const fuentes = useMemo<Fuente[]>(() => {
    const list: Fuente[] = [{ id: 'google', label: 'Google', color: 'text-amber-500', conEstrellas: true }];
    if (month >= SPLIT_PY_FROM) {
      list.push({ id: 'pedidosya_resto', label: 'Pedidos Ya · Resto', color: 'text-red-500', conEstrellas: true, conPedidos: true });
      list.push({ id: 'pedidosya_cafe', label: 'Pedidos Ya · Café', color: 'text-orange-500', conEstrellas: true, conPedidos: true });
    } else {
      list.push({ id: 'pedidosya', label: 'Pedidos Ya', color: 'text-red-500', conEstrellas: true, conPedidos: true });
    }
    list.push({ id: 'instagram', label: 'Instagram', color: 'text-purple-500', conEstrellas: false });
    return list;
  }, [month]);
  const [semana, setSemana] = useState(1);
  const [data, setData] = useState<Record<string, Row>>({}); // `${fuente}|${branchId}` -> Row
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  // Modal para leer/editar el comentario completo (se cortan en la tabla).
  const [modal, setModal] = useState<{ f: string; b: string; bn: string; fl: string } | null>(null);

  const key = (f: string, b: string) => `${f}|${b}`;
  // % negativo de la semana ANTERIOR por `${fuente}|${branchId}`, para comparar la evolución.
  const [prevNeg, setPrevNeg] = useState<Record<string, number>>({});
  // Pedidos de la semana ANTERIOR por `${fuente}|${branchId}`, para comparar la variación.
  const [prevPed, setPrevPed] = useState<Record<string, number>>({});
  // Reseñas (cantidad) de la semana ANTERIOR por `${fuente}|${branchId}`.
  const [prevCant, setPrevCant] = useState<Record<string, number>>({});
  // Filas que existen en la base para la semana actual. Al guardar, una fila que se
  // vació hay que BORRARLA (si no, el upsert la omite y reaparece al recargar).
  const loadedKeysRef = useRef<Set<string>>(new Set());

  // % negativo (2-1★) de una semana puntual, por fuente|sucursal. Para Pedidos Ya el
  // denominador es "pedidos" (autocompletado desde py_comercial_periodo si aplica); para
  // el resto, el total de reseñas. Se usa para comparar contra la semana anterior.
  const fetchWeekNegPct = async (w: number): Promise<{ neg: Record<string, number>; ped: Record<string, number>; cant: Record<string, number> }> => {
    const out: Record<string, number> = {};
    const outPed: Record<string, number> = {};
    const outCant: Record<string, number> = {};
    if (w < 1) return { neg: out, ped: outPed, cant: outCant };
    const { data: rows } = await supabase.from('mkt_atencion_cliente').select('*').eq('anio', anio).eq('mes', mes).eq('semana', w);
    const base: Record<string, { bajas: number; cantidad: number; pedidos: number }> = {};
    ((rows as any[]) || []).forEach(r => {
      base[key(r.fuente, r.branch_id)] = { bajas: Number(r.estrellas_bajas) || 0, cantidad: Number(r.cantidad) || 0, pedidos: Number(r.pedidos) || 0 };
    });
    try {
      const { data: pyRows } = await supabase.from('py_comercial_periodo')
        .select('sucursal, marca, pedidos, semana').eq('anio', anio).eq('mes', mes).eq('semana', w);
      const pyByLoc: Record<string, { Craft: number; 'Craft Café': number }> = {};
      ((pyRows as any[]) || []).forEach(r => {
        const loc = canonKey(r.sucursal); const mk = deriveMarca(r.sucursal);
        const e = (pyByLoc[loc] ||= { Craft: 0, 'Craft Café': 0 }); e[mk] += Number(r.pedidos) || 0;
      });
      operative.forEach(b => {
        const e = pyByLoc[canonKey(b.name)]; if (!e) return;
        const applyPed = (fid: string, ped: number) => { if (ped > 0) { const k = key(fid, b.id); base[k] = { ...(base[k] || { bajas: 0, cantidad: 0, pedidos: 0 }), pedidos: ped }; } };
        if (month >= SPLIT_PY_FROM) { applyPed('pedidosya_resto', e.Craft); applyPed('pedidosya_cafe', e['Craft Café']); }
        else applyPed('pedidosya', e.Craft + e['Craft Café']);
      });
    } catch { /* py opcional */ }
    fuentes.forEach(f => {
      operative.forEach(b => {
        const d = base[key(f.id, b.id)]; if (!d) return;
        const denom = f.conPedidos ? d.pedidos : d.cantidad;
        if (denom > 0) out[key(f.id, b.id)] = (d.bajas / denom) * 100;
        if (f.conPedidos && d.pedidos > 0) outPed[key(f.id, b.id)] = d.pedidos;
        if (d.cantidad > 0) outCant[key(f.id, b.id)] = d.cantidad;
      });
    });
    return { neg: out, ped: outPed, cant: outCant };
  };

  const cargar = async () => {
    setLoading(true);
    try {
      const mensual = semana === 0; // pestaña "Mensual" = suma de todas las semanas
      // Comparación con la semana anterior (solo en vista semanal, de la semana 2 en adelante).
      const prevWk = (!mensual && semana >= 2) ? await fetchWeekNegPct(semana - 1) : { neg: {}, ped: {}, cant: {} };
      setPrevNeg(prevWk.neg);
      setPrevPed(prevWk.ped);
      setPrevCant(prevWk.cant);
      let q = supabase.from('mkt_atencion_cliente').select('*').eq('anio', anio).eq('mes', mes);
      if (!mensual) q = q.eq('semana', semana);
      const { data: rows } = await q;
      const map: Record<string, Row> = {};

      if (mensual) {
        // Acumula cantidad/estrellas/comentarios por (fuente,sucursal) y guarda los
        // pedidos cargados a mano por semana para luego sumar el pedido efectivo.
        const storedPedBySem: Record<string, Record<number, number>> = {};
        ((rows as any[]) || []).forEach(r => {
          const k = key(r.fuente, r.branch_id);
          const cur = map[k] || { pedidos: 0, cantidad: 0, altas: 0, bajas: 0, comentarios: '' };
          cur.cantidad += Number(r.cantidad) || 0;
          cur.altas += Number(r.estrellas_altas) || 0;
          cur.bajas += Number(r.estrellas_bajas) || 0;
          const c = (r.comentarios || '').trim();
          if (c) cur.comentarios = cur.comentarios ? `${cur.comentarios} · ${c}` : c;
          map[k] = cur;
          (storedPedBySem[k] ||= {})[Number(r.semana)] = Number(r.pedidos) || 0;
        });
        // Pedidos efectivos del mes = suma por semana de (Pedidos Ya si >0, si no lo cargado a mano)
        try {
          const { data: pyRows } = await supabase.from('py_comercial_periodo')
            .select('sucursal, marca, pedidos, semana').eq('anio', anio).eq('mes', mes);
          const pyByLocSem: Record<string, Record<number, { Craft: number; 'Craft Café': number }>> = {};
          ((pyRows as any[]) || []).forEach(r => {
            const loc = canonKey(r.sucursal); const mk = deriveMarca(r.sucursal); const sem = Number(r.semana);
            const e = ((pyByLocSem[loc] ||= {})[sem] ||= { Craft: 0, 'Craft Café': 0 });
            e[mk] += Number(r.pedidos) || 0;
          });
          const sumPed = (fuenteId: string, b: Branch, marca: 'Craft' | 'Cafe' | 'both') => {
            let s = 0;
            for (let w = 1; w <= 4; w++) {
              const ps = pyByLocSem[canonKey(b.name)]?.[w];
              const py = ps ? (marca === 'Craft' ? ps.Craft : marca === 'Cafe' ? ps['Craft Café'] : ps.Craft + ps['Craft Café']) : 0;
              const stored = storedPedBySem[key(fuenteId, b.id)]?.[w] || 0;
              s += py > 0 ? py : stored;
            }
            return s;
          };
          const setPed = (fuenteId: string, b: string, ped: number) => {
            if (!(ped > 0)) return;
            const k = key(fuenteId, b);
            map[k] = { ...(map[k] || { pedidos: 0, cantidad: 0, altas: 0, bajas: 0, comentarios: '' }), pedidos: ped };
          };
          operative.forEach(b => {
            if (month >= SPLIT_PY_FROM) {
              setPed('pedidosya_resto', b.id, sumPed('pedidosya_resto', b, 'Craft'));
              setPed('pedidosya_cafe', b.id, sumPed('pedidosya_cafe', b, 'Cafe'));
            } else {
              setPed('pedidosya', b.id, sumPed('pedidosya', b, 'both'));
            }
          });
        } catch (e) { /* py opcional */ }

        loadedKeysRef.current = new Set();
        setData(map);
        return;
      }

      ((rows as any[]) || []).forEach(r => { map[key(r.fuente, r.branch_id)] = { pedidos: Number(r.pedidos) || 0, cantidad: Number(r.cantidad) || 0, altas: Number(r.estrellas_altas) || 0, bajas: Number(r.estrellas_bajas) || 0, comentarios: r.comentarios || '' }; });
      loadedKeysRef.current = new Set(Object.keys(map)); // filas realmente guardadas en la base (antes del autocompletado)

      // Autocompletar "Pedidos" desde el módulo Pedidos Ya (py_comercial_periodo), por la
      // misma semana del negocio. Se cruza por local (normLoc) y marca. Solo pisa cuando
      // Pedidos Ya tiene pedidos (>0), para no borrar lo cargado a mano.
      try {
        const { data: pyRows } = await supabase.from('py_comercial_periodo')
          .select('sucursal, marca, pedidos, semana').eq('anio', anio).eq('mes', mes).eq('semana', semana);
        const pyByLoc: Record<string, { Craft: number; 'Craft Café': number }> = {};
        ((pyRows as any[]) || []).forEach(r => {
          const loc = canonKey(r.sucursal);
          const mk = deriveMarca(r.sucursal);
          const e = (pyByLoc[loc] ||= { Craft: 0, 'Craft Café': 0 });
          e[mk] += Number(r.pedidos) || 0;
        });
        const setPed = (fuenteId: string, b: string, ped: number) => {
          if (!(ped > 0)) return;
          const k = key(fuenteId, b);
          const cur = map[k] || { pedidos: 0, cantidad: 0, altas: 0, bajas: 0, comentarios: '' };
          map[k] = { ...cur, pedidos: ped };
        };
        operative.forEach(b => {
          const e = pyByLoc[canonKey(b.name)];
          if (!e) return;
          if (month >= SPLIT_PY_FROM) {
            setPed('pedidosya_resto', b.id, e.Craft);
            setPed('pedidosya_cafe', b.id, e['Craft Café']);
          } else {
            setPed('pedidosya', b.id, e.Craft + e['Craft Café']);
          }
        });
      } catch (e) { /* py opcional */ }

      setData(map);
    } catch (e) { console.warn('Atención load error', e); }
    finally { setLoading(false); }
  };
  useEffect(() => { cargar(); /* eslint-disable-next-line */ }, [anio, mes, semana]);

  const get = (f: string, b: string): Row => data[key(f, b)] || { pedidos: 0, cantidad: 0, altas: 0, bajas: 0, comentarios: '' };
  const set = (f: string, b: string, patch: Partial<Row>) => setData(prev => ({ ...prev, [key(f, b)]: { ...get(f, b), ...patch } }));

  const guardar = async () => {
    if (isReadOnly) return;
    setSaving(true);
    try {
      const payload: any[] = [];
      const borrar: Array<{ f: string; b: string }> = [];
      fuentes.forEach(f => operative.forEach(b => {
        const k = key(f.id, b.id);
        const r = data[k];
        const vacia = !r || (!r.pedidos && !r.cantidad && !r.altas && !r.bajas && !(r.comentarios || '').trim());
        if (!vacia) {
          payload.push({ anio, mes, semana, fuente: f.id, branch_id: b.id, pedidos: r.pedidos || 0, cantidad: r.cantidad || 0, estrellas_altas: r.altas || 0, estrellas_bajas: r.bajas || 0, comentarios: (r.comentarios || '').trim() || null });
        } else if (loadedKeysRef.current.has(k)) {
          // Estaba guardada y quedó vacía → borrarla para que no reaparezca.
          borrar.push({ f: f.id, b: b.id });
        }
      }));
      if (payload.length === 0 && borrar.length === 0) { alert('No hay datos cargados para guardar.'); setSaving(false); return; }
      for (const d of borrar) {
        await supabase.from('mkt_atencion_cliente').delete().match({ anio, mes, semana, fuente: d.f, branch_id: d.b });
      }
      if (payload.length > 0) {
        const { error } = await supabase.from('mkt_atencion_cliente').upsert(payload, { onConflict: 'anio,mes,semana,fuente,branch_id' });
        if (error) throw error;
      }
      await cargar();
      alert('Guardado.');
    } catch (e: any) { alert('No se pudo guardar: ' + (e.message || e)); }
    finally { setSaving(false); }
  };

  const pct = (n: number, tot: number) => tot > 0 ? `${((n / tot) * 100).toFixed(0)}%` : '—';

  // Rango de fechas de la semana/mes para el encabezado del PDF (ej. "15 al 21 Diciembre").
  const rangoPdfLabel = () => {
    const mesN = MESES_PDF[(mes || 1) - 1];
    if (semana === 0) return `Mensual · ${mesN}`;
    const [ini, fin] = SEM_RANGO[semana - 1].split('-');
    const finReal = fin === 'fin' ? String(new Date(anio, mes, 0).getDate()) : fin;
    return `${ini} al ${finReal} ${mesN}`;
  };

  const nombrePdf = (f: Fuente) => f.id === 'pedidosya_resto' ? 'PY Restó'
    : f.id === 'pedidosya_cafe' ? 'PY Café'
    : f.id === 'pedidosya' ? 'Pedidos Ya' : f.label;
  // Variación del % negativo vs la semana anterior, en puntos. Texto apto para el PDF
  // (sin flechas ▲▼ que no existen en las fuentes estándar de jsPDF): el color lo pone
  // didParseCell según el signo. '-' = mejoró, '+' = empeoró.
  const deltaTexto = (cur: number | null, prev: number | undefined) => {
    if (cur === null || prev === undefined) return '—';
    const dd = Math.round(cur - prev);
    if (dd === 0) return '=';
    return `${dd < 0 ? '-' : '+'}${Math.abs(dd)} ${Math.abs(dd) === 1 ? 'pt' : 'pts'}`;
  };
  // Variación de PEDIDOS vs la semana anterior, en cantidad. Signo: '+' = más pedidos
  // (mejor), '-' = menos. El color lo pone didParseCell (verde=+, rojo=-).
  const deltaPedTexto = (cur: number, prev: number | undefined) => {
    if (prev === undefined || !(cur > 0)) return '—';
    const dd = cur - prev;
    if (dd === 0) return '=';
    return `${dd < 0 ? '-' : '+'}${Math.abs(dd)}`;
  };

  // Dibuja en el documento la página (encabezado + tabla) de UNA fuente, con el estilo CRAFT.
  const renderFuentePdf = (doc: jsPDF, f: Fuente) => {
    const PW = doc.internal.pageSize.getWidth();
    const RED: [number, number, number] = [237, 28, 36];
    const CREAM: [number, number, number] = [247, 243, 236];
    const DARK: [number, number, number] = [55, 55, 55];

    doc.setFont('helvetica', 'bold');
    doc.setTextColor(RED[0], RED[1], RED[2]);
    doc.setFontSize(34);
    doc.text('CRAFT', 14, 23);
    doc.setTextColor(70, 70, 70);
    doc.setFontSize(15);
    doc.text(`Relevamiento ${nombrePdf(f)}`, PW - 14, 15, { align: 'right' });
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(13);
    doc.text(rangoPdfLabel(), PW - 14, 22, { align: 'right' });

    const conPed = !!f.conPedidos;
    const filas = operative
      .map(b => ({ b, r: get(f.id, b.id) }))
      .filter(({ r }) => (r.pedidos || 0) > 0 || (r.cantidad || 0) > 0 || (r.comentarios || '').trim() !== '');

    // Columnas: Sucursal · [Cant pedidos · Ped vs ant] · Reseñas · Reseñas vs ant · 5-3 · 2-1 · % NEG · % Neg vs ant · Comentarios
    const head = conPed
      ? [['', 'CANT DE\nPEDIDOS', 'PEDIDOS\nVS ANT.', 'RESEÑAS\n(TOTAL)', 'RESEÑAS\nVS ANT.', '5-3', '2-1', '% NEG', '% NEG\nVS ANT.', 'COMENTARIOS NEGATIVOS']]
      : [['', 'RESEÑAS\n(TOTAL)', 'RESEÑAS\nVS ANT.', '5-3', '2-1', '% NEG', '% NEG\nVS ANT.', 'COMENTARIOS NEGATIVOS']];
    const body = filas.map(({ b, r }) => {
      const base = conPed ? (r.pedidos || 0) : r.cantidad;
      const cur = base > 0 ? (r.bajas / base) * 100 : null;
      const pctNeg = cur !== null ? `${Math.round(cur)}%` : '—';
      const vs = deltaTexto(cur, prevNeg[key(f.id, b.id)]);
      const vsPed = deltaPedTexto(r.pedidos || 0, prevPed[key(f.id, b.id)]);
      const vsCant = deltaPedTexto(r.cantidad || 0, prevCant[key(f.id, b.id)]);
      const name = b.name.replace(/^craft\s+/i, '').toUpperCase();
      return conPed
        ? [name, String(r.pedidos || 0), vsPed, String(r.cantidad || 0), vsCant, String(r.altas || 0), String(r.bajas || 0), pctNeg, vs, r.comentarios || '']
        : [name, String(r.cantidad || 0), vsCant, String(r.altas || 0), String(r.bajas || 0), pctNeg, vs, r.comentarios || ''];
    });
    // Índices de las columnas de variación (para colorear según signo).
    const pedVsIdx = conPed ? 2 : -1;   // pedidos: + = verde (más), - = rojo (menos)
    const cantVsIdx = conPed ? 4 : 2;   // reseñas: + = verde (más), - = rojo (menos)
    const negVsIdx = conPed ? 8 : 6;    // % neg: - = verde (mejoró), + = rojo (empeoró)
    const columnStyles: any = conPed ? {
      0: { fillColor: RED, textColor: [255, 255, 255], fontStyle: 'bold', halign: 'center', cellWidth: 24, fontSize: 9 },
      1: { halign: 'center', cellWidth: 19, fontSize: 13, fontStyle: 'bold', textColor: [70, 70, 70] },
      2: { halign: 'center', cellWidth: 15, fontSize: 9, fontStyle: 'bold' },
      3: { halign: 'center', cellWidth: 18, fontSize: 12, fontStyle: 'bold', textColor: [70, 70, 70] },
      4: { halign: 'center', cellWidth: 15, fontSize: 9, fontStyle: 'bold' },
      5: { halign: 'center', cellWidth: 12, fontSize: 12, fontStyle: 'bold', textColor: [70, 70, 70] },
      6: { halign: 'center', cellWidth: 12, fontSize: 12, fontStyle: 'bold', textColor: [70, 70, 70] },
      7: { halign: 'center', cellWidth: 14, fontSize: 11, fontStyle: 'bold', textColor: RED },
      8: { halign: 'center', cellWidth: 15, fontSize: 9, fontStyle: 'bold' },
      9: { halign: 'left', fontSize: 7.5, textColor: [95, 65, 65] },
    } : {
      0: { fillColor: RED, textColor: [255, 255, 255], fontStyle: 'bold', halign: 'center', cellWidth: 30, fontSize: 9 },
      1: { halign: 'center', cellWidth: 22, fontSize: 13, fontStyle: 'bold', textColor: [70, 70, 70] },
      2: { halign: 'center', cellWidth: 16, fontSize: 9, fontStyle: 'bold' },
      3: { halign: 'center', cellWidth: 16, fontSize: 13, fontStyle: 'bold', textColor: [70, 70, 70] },
      4: { halign: 'center', cellWidth: 16, fontSize: 13, fontStyle: 'bold', textColor: [70, 70, 70] },
      5: { halign: 'center', cellWidth: 16, fontSize: 11, fontStyle: 'bold', textColor: RED },
      6: { halign: 'center', cellWidth: 17, fontSize: 9, fontStyle: 'bold' },
      7: { halign: 'left', fontSize: 7.5, textColor: [95, 65, 65] },
    };

    autoTable(doc, {
      head, body, startY: 30, theme: 'grid',
      styles: { font: 'helvetica', fontSize: 8, cellPadding: 2.5, lineColor: [255, 255, 255], lineWidth: 0.7, textColor: DARK, valign: 'middle', fillColor: CREAM },
      headStyles: { fillColor: RED, textColor: [255, 255, 255], fontStyle: 'bold', fontSize: 9, halign: 'center', valign: 'middle' },
      columnStyles,
      margin: { left: 14, right: 14 },
      // Color de las columnas de variación según el signo.
      didParseCell: (data: any) => {
        if (data.section !== 'body') return;
        const t = String(data.cell.raw || '');
        if (data.column.index === negVsIdx) {
          // % neg: verde si bajó (-), rojo si subió (+), gris si = o sin dato.
          data.cell.styles.textColor = t.startsWith('-') ? [16, 150, 80] : t.startsWith('+') ? [220, 30, 40] : [150, 150, 150];
        } else if ((pedVsIdx >= 0 && data.column.index === pedVsIdx) || data.column.index === cantVsIdx) {
          // pedidos / reseñas: verde si subió (+), rojo si bajó (-), gris si = o sin dato.
          data.cell.styles.textColor = t.startsWith('+') ? [16, 150, 80] : t.startsWith('-') ? [220, 30, 40] : [150, 150, 150];
        }
      },
    });

    const finalY = (doc as any).lastAutoTable?.finalY || 30;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.setTextColor(130, 130, 130);
    doc.text('% NEG = reseñas negativas (2-1 estrellas) / ' + (conPed ? 'total de pedidos' : 'total de reseñas') + '.   % NEG VS ANT. = cambio en puntos vs la semana anterior (verde = mejoró, rojo = empeoró).', 14, finalY + 6);
    doc.text('RESEÑAS VS ANT. = cambio en la cantidad de reseñas vs la semana anterior (verde = más reseñas, rojo = menos).', 14, finalY + 10);
    if (conPed) doc.text('PEDIDOS VS ANT. = cambio en la cantidad de pedidos vs la semana anterior (verde = más pedidos, rojo = menos).', 14, finalY + 14);
  };

  // Exporta UNA fuente a PDF.
  const exportarPDF = (f: Fuente) => {
    const doc = new jsPDF('l', 'mm', 'a4');
    renderFuentePdf(doc, f);
    doc.save(`Relevamiento_${nombrePdf(f).replace(/[^\w]+/g, '_')}_${month}_${semana === 0 ? 'mensual' : 'sem' + semana}.pdf`);
  };

  // Exporta TODAS las fuentes con reseñas (Google, Pedidos Ya Resto/Café, etc.) en un solo archivo.
  const exportarPDFTotal = () => {
    const doc = new jsPDF('l', 'mm', 'a4');
    const conReseñas = fuentes.filter(f => f.conEstrellas);
    conReseñas.forEach((f, i) => {
      if (i > 0) doc.addPage();
      renderFuentePdf(doc, f);
    });
    doc.save(`Relevamiento_TOTAL_${month}_${semana === 0 ? 'mensual' : 'sem' + semana}.pdf`);
  };
  const numInp = 'w-16 bg-bg-card border border-border-dim rounded px-1.5 py-1 text-[11px] font-mono font-bold text-text-main outline-none focus:border-brand-500 text-center';

  const mensual = semana === 0;
  const editable = !isReadOnly && !mensual;
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-1 flex-wrap bg-bg-accent/30 p-1 rounded-lg border border-border-dim/60 w-fit">
          {[1, 2, 3, 4].map(w => (
            <button key={w} onClick={() => setSemana(w)}
              className={cn('px-2.5 py-1.5 text-[10px] font-black uppercase rounded', semana === w ? 'bg-brand-500 text-white' : 'text-text-dim hover:text-text-main')}>
              Sem {w} <span className="opacity-60">({SEM_RANGO[w - 1]})</span>
            </button>
          ))}
          <button onClick={() => setSemana(0)}
            className={cn('px-2.5 py-1.5 text-[10px] font-black uppercase rounded', mensual ? 'bg-brand-500 text-white' : 'text-text-dim hover:text-text-main')}>
            Mensual <span className="opacity-60">(todas)</span>
          </button>
          {loading && <Loader2 size={14} className="animate-spin text-brand-500 ml-1" />}
        </div>
        <button type="button" onClick={exportarPDFTotal}
          title="Exportar todas las fuentes (Google, Pedidos Ya Resto/Café…) en un solo PDF"
          className="flex items-center gap-1.5 text-[10px] font-black uppercase tracking-wider text-white bg-brand-500 hover:bg-brand-600 rounded-lg px-3 py-2 transition-colors shadow-sm">
          <Download size={14} /> PDF Total
        </button>
      </div>
      {mensual && <p className="text-[10px] text-text-dim font-bold uppercase -mt-1">Suma de las 4 semanas del mes · solo lectura. Los comentarios se concatenan.</p>}

      {fuentes.map(f => (
        <div key={f.id} className="bg-bg-sidebar border border-border-dim rounded-xl shadow-sm overflow-x-auto">
          <div className="px-4 pt-3 pb-2 flex items-center gap-2 border-b border-border-dim/50">
            <Star size={14} className={f.color} />
            <h3 className={cn('text-[12px] font-black uppercase tracking-wider', f.color)}>{f.label}</h3>
            {f.conEstrellas && (
              <button type="button" onClick={() => exportarPDF(f)}
                title="Exportar este relevamiento a PDF"
                className="ml-auto flex items-center gap-1 text-[10px] font-black uppercase tracking-wider text-brand-500 hover:text-brand-600 border border-brand-500/40 hover:border-brand-500 rounded px-2 py-1 transition-colors">
                <Download size={13} /> PDF
              </button>
            )}
          </div>
          <table className="w-full text-[12px] border-collapse min-w-[720px]">
            <thead><tr className="bg-bg-accent/20 text-text-dim">
              <th className="p-2.5 text-left text-[9px] font-black uppercase tracking-widest">Sucursal</th>
              {f.conPedidos && <th className="p-2.5 text-center text-[9px] font-black uppercase tracking-widest" title="Se autocompleta desde el módulo Pedidos Ya (por local, marca y semana). Podés ajustarlo a mano.">
                Pedidos
                <span className="block text-[7px] font-bold text-indigo-500 normal-case tracking-normal">⟳ se autocompleta</span>
              </th>}
              {f.conEstrellas && <>
                <th className="p-2.5 text-center text-[9px] font-black uppercase tracking-widest">Reseñas</th>
                <th className="p-2.5 text-center text-[9px] font-black uppercase tracking-widest">5-3 ★</th>
                <th className="p-2.5 text-center text-[9px] font-black uppercase tracking-widest" title="Reseñas 5-3★ ÷ total de reseñas">%
                  <span className="block text-[7px] font-bold text-text-dim/70 normal-case tracking-normal">÷ reseñas</span>
                </th>
                <th className="p-2.5 text-center text-[9px] font-black uppercase tracking-widest">2-1 ★</th>
                <th className="p-2.5 text-center text-[9px] font-black uppercase tracking-widest" title={f.conPedidos ? 'Reseñas 2-1★ ÷ total de pedidos' : 'Reseñas 2-1★ ÷ total de reseñas'}>%
                  <span className="block text-[7px] font-bold text-text-dim/70 normal-case tracking-normal">{f.conPedidos ? '÷ pedidos' : '÷ reseñas'}</span>
                </th>
              </>}
              <th className="p-2.5 text-left text-[9px] font-black uppercase tracking-widest">Comentarios negativos / quejas / sugerencias</th>
            </tr></thead>
            <tbody>
              {operative.map(b => {
                const r = get(f.id, b.id);
                // % negativo actual y comparación vs la semana anterior (en puntos porcentuales)
                const baseNeg = f.conPedidos ? (r.pedidos || 0) : r.cantidad;
                const curNeg = baseNeg > 0 ? (r.bajas / baseNeg) * 100 : null;
                const prev = prevNeg[key(f.id, b.id)];
                const delta = (!mensual && semana >= 2 && curNeg !== null && prev !== undefined) ? curNeg - prev : null;
                // Variación de PEDIDOS vs la semana anterior (más pedidos = mejor → ▲ verde)
                const prevP = prevPed[key(f.id, b.id)];
                const dPed = (!mensual && semana >= 2 && (r.pedidos || 0) > 0 && prevP !== undefined) ? (r.pedidos || 0) - prevP : null;
                const dPedPct = (dPed !== null && prevP > 0) ? (dPed / prevP) * 100 : null;
                // Variación de RESEÑAS (cantidad) vs la semana anterior (más reseñas = mejor → ▲ verde)
                const prevC = prevCant[key(f.id, b.id)];
                const dCant = (!mensual && semana >= 2 && (r.cantidad || 0) > 0 && prevC !== undefined) ? (r.cantidad || 0) - prevC : null;
                const dCantPct = (dCant !== null && prevC > 0) ? (dCant / prevC) * 100 : null;
                return (
                  <tr key={b.id} className="border-t border-border-dim/25">
                    <td className="p-2.5 text-left font-bold text-text-main whitespace-nowrap">{b.name}</td>
                    {f.conPedidos && <td className="p-2.5 text-center">
                      <input type="number" disabled={!editable} className={numInp} value={r.pedidos || ''} onChange={e => set(f.id, b.id, { pedidos: parseInt(e.target.value) || 0 })} />
                      {dPed !== null && (
                        <div
                          title={`Semana ${semana - 1}: ${prevP} pedidos · ${dPed > 0 ? 'subió' : dPed < 0 ? 'bajó' : 'igual'} ${Math.abs(dPed)}${dPedPct !== null ? ` (${dPed > 0 ? '+' : ''}${dPedPct.toFixed(0)}%)` : ''}`}
                          className={cn('text-[8px] font-black mt-0.5 leading-tight', dPed > 0 ? 'text-emerald-500' : dPed < 0 ? 'text-red-500' : 'text-text-dim')}>
                          {dPed > 0 ? '▲' : dPed < 0 ? '▼' : '='} {dPed > 0 ? '+' : ''}{dPed}
                          <span className="block text-[6px] text-text-dim/70 normal-case tracking-normal">vs sem {semana - 1}</span>
                        </div>
                      )}
                    </td>}
                    {f.conEstrellas && <>
                      <td className="p-2.5 text-center">
                        <input type="number" disabled={!editable} className={numInp} value={r.cantidad || ''} onChange={e => set(f.id, b.id, { cantidad: parseInt(e.target.value) || 0 })} />
                        {dCant !== null && (
                          <div
                            title={`Semana ${semana - 1}: ${prevC} reseñas · ${dCant > 0 ? 'subió' : dCant < 0 ? 'bajó' : 'igual'} ${Math.abs(dCant)}${dCantPct !== null ? ` (${dCant > 0 ? '+' : ''}${dCantPct.toFixed(0)}%)` : ''}`}
                            className={cn('text-[8px] font-black mt-0.5 leading-tight', dCant > 0 ? 'text-emerald-500' : dCant < 0 ? 'text-red-500' : 'text-text-dim')}>
                            {dCant > 0 ? '▲' : dCant < 0 ? '▼' : '='} {dCant > 0 ? '+' : ''}{dCant}
                            <span className="block text-[6px] text-text-dim/70 normal-case tracking-normal">vs sem {semana - 1}</span>
                          </div>
                        )}
                      </td>
                      <td className="p-2.5 text-center"><input type="number" disabled={!editable} className={numInp} value={r.altas || ''} onChange={e => set(f.id, b.id, { altas: parseInt(e.target.value) || 0 })} /></td>
                      <td className="p-2.5 text-center font-mono text-emerald-500 font-bold">{pct(r.altas, r.cantidad)}</td>
                      <td className="p-2.5 text-center"><input type="number" disabled={!editable} className={numInp} value={r.bajas || ''} onChange={e => set(f.id, b.id, { bajas: parseInt(e.target.value) || 0 })} /></td>
                      {/* % negativas: sobre el TOTAL DE PEDIDOS cuando la fuente tiene pedidos (Pedidos Ya); si no, sobre reseñas */}
                      <td className="p-2.5 text-center">
                        <div className="font-mono text-red-500 font-bold">{pct(r.bajas, baseNeg)}</div>
                        {delta !== null && (
                          <div
                            title={`Semana ${semana - 1}: ${prev.toFixed(0)}% · ${delta < 0 ? 'bajó' : delta > 0 ? 'subió' : 'igual'} ${Math.abs(delta).toFixed(0)} pts`}
                            className={cn('text-[8px] font-black mt-0.5 leading-tight', Math.round(delta) < 0 ? 'text-emerald-500' : Math.round(delta) > 0 ? 'text-red-500' : 'text-text-dim')}>
                            {Math.round(delta) < 0 ? '▼' : Math.round(delta) > 0 ? '▲' : '='} {Math.abs(Math.round(delta))} pts
                            <span className="block text-[6px] text-text-dim/70 normal-case tracking-normal">vs sem {semana - 1}</span>
                          </div>
                        )}
                      </td>
                    </>}
                    <td className="p-2.5">
                      <button type="button" onClick={() => setModal({ f: f.id, b: b.id, bn: b.name, fl: f.label })}
                        title="Ver / editar el comentario completo"
                        className="group w-full min-w-[240px] flex items-center gap-2 bg-bg-card border border-border-dim rounded px-2 py-1.5 text-[11px] text-left outline-none hover:border-brand-500 transition-colors">
                        <span className={cn('flex-1 truncate', r.comentarios ? 'text-text-main' : 'text-text-dim')}>{r.comentarios || '—'}</span>
                        <Maximize2 size={12} className="shrink-0 text-text-dim group-hover:text-brand-500" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {f.conEstrellas && (
            <p className="px-4 py-2 text-[8px] text-text-dim font-bold uppercase tracking-wide border-t border-border-dim/50 opacity-70">
              % positivas (5-3★) = reseñas 5-3★ ÷ total de reseñas · % negativas (2-1★) = reseñas 2-1★ ÷ {f.conPedidos ? 'total de pedidos' : 'total de reseñas'} · en %, ▼ verde = mejoró / ▲ rojo = empeoró vs la semana anterior{f.conPedidos ? ' · en Pedidos, ▲ verde = más pedidos / ▼ rojo = menos vs la semana anterior' : ''}
            </p>
          )}
        </div>
      ))}

      {editable && (
        <div className="flex justify-end">
          <button onClick={guardar} disabled={saving}
            className="flex items-center gap-2 bg-brand-500 hover:bg-brand-600 text-white rounded-lg px-5 py-2.5 text-[10px] font-black uppercase tracking-widest disabled:opacity-50">
            {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Guardar {monthLabelShort(month)} · Sem {semana}
          </button>
        </div>
      )}

      {modal && (() => {
        const r = get(modal.f, modal.b);
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => setModal(null)}>
            <div className="bg-bg-sidebar border border-border-dim rounded-xl shadow-2xl w-full max-w-lg" onClick={e => e.stopPropagation()}>
              <div className="flex items-center justify-between px-4 py-3 border-b border-border-dim">
                <div>
                  <div className="text-[12px] font-black uppercase text-text-main tracking-wide">{modal.bn}</div>
                  <div className="text-[9px] font-bold uppercase text-text-dim tracking-widest">{modal.fl} · Comentarios · {monthLabelShort(month)} · {mensual ? 'Mensual' : `Sem ${semana}`}</div>
                </div>
                <button onClick={() => setModal(null)} className="text-text-dim hover:text-text-main"><X size={18} /></button>
              </div>
              <div className="p-4">
                <textarea autoFocus disabled={!editable} value={r.comentarios}
                  onChange={e => set(modal.f, modal.b, { comentarios: e.target.value })}
                  placeholder="Sin comentarios cargados."
                  className="w-full h-64 bg-bg-card border border-border-dim rounded-lg p-3 text-[12px] text-text-main outline-none focus:border-brand-500 resize-none leading-relaxed" />
                {editable && <p className="text-[9px] text-text-dim mt-2">Los cambios se guardan con el botón <b className="text-text-main">Guardar</b> de la pantalla.</p>}
                {mensual && <p className="text-[9px] text-text-dim mt-2">Vista mensual (suma de las 4 semanas) · solo lectura.</p>}
              </div>
              <div className="flex justify-end px-4 py-3 border-t border-border-dim">
                <button onClick={() => setModal(null)}
                  className="bg-brand-500 hover:bg-brand-600 text-white rounded-lg px-5 py-2 text-[10px] font-black uppercase tracking-widest">Listo</button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
function monthLabelShort(m: string) { const MESES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic']; const [y, mm] = m.split('-'); return `${MESES[(parseInt(mm, 10) || 1) - 1]} ${y}`; }
