/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useMemo, useRef } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { 
  Package, 
  Search, 
  Filter, 
  ArrowUpDown, 
  Info, 
  MoreHorizontal, 
  Plus, 
  History, 
  Save, 
  X,
  ArrowRightLeft,
  ShoppingBag,
  CalendarDays,
  FileText,
  Loader2
} from 'lucide-react';
import { cn } from '@/src/lib/utils';
import { Branch, StockItem } from '../types';
import { supabase } from '../lib/supabase';

interface PartialEntry {
  id: string;
  date: string;
  type: 'compra' | 'movimiento';
  quantity: number;
  note: string;
}

export default function StockView({ 
  selectedBranchId, 
  branches, 
  userRole,
  controlledItemIds = [],
  items = [],
  isReadOnly
}: { 
  selectedBranchId: string, 
  branches: Branch[],
  userRole?: string,
  controlledItemIds?: string[],
  items?: StockItem[],
  isReadOnly?: boolean
}) {
  const activeBranch = branches.find(b => b.id === selectedBranchId);
  // El Centro de Producción / Almacén no vende: no aplica "Ventas Teóricas" y todos los campos son editables
  const isAlmacen = selectedBranchId === 'n4ncoary3' || /almac/i.test(activeBranch?.name || '');
  const isAdmin = userRole === 'dueño' || userRole === 'administrativo';
  const isEncargado = !isAdmin;

  const [searchTerm, setSearchTerm] = useState('');
  const [selectedDate, setSelectedDate] = useState(new Date().toISOString().split('T')[0]);
  const [viewMode, setViewMode] = useState<'semana' | 'mes'>('semana');
  const [loading, setLoading] = useState(true);
  const [closedWeeks, setClosedWeeks] = useState<Record<string, boolean>>({}); // key: branchId-month-weekNum-itemId

  const getWeekNumber = (dateStr: string) => {
    const day = parseInt(dateStr.split('-')[2]);
    if (day <= 7) return 1;
    if (day <= 14) return 2;
    if (day <= 21) return 3;
    return 4;
  };
  
  // Data state stored by Date and then by Item ID
  const [dailyData, setDailyData] = useState<Record<string, Record<string, {
    ei: number;
    prestamosEnviados: number;
    prestamosRecibidos: number;
    consumoPersonal: number;
    ef: number;
    ventasTeorico: number;
    decomisos: number;
    compras: number;
    produccion: number;
    recupero: number;
    ventasPersonal: number;
  }>>>({});

  const [localControlledItemIds, setLocalControlledItemIds] = useState<string[]>(controlledItemIds);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Guardado "debounced" por celda (clave: `${date}|${itemId}|${field}`). Evita que cada tecla
  // dispare un upsert independiente que pueda llegar desordenado a la base y pisar el valor
  // final con uno anterior (ej.: tipeando 240 quedaba guardado 24).
  const saveTimers = useRef<Record<string, { timer: ReturnType<typeof setTimeout>; persist: () => void }>>({});
  // Al desmontar el componente, forzar el guardado de lo que haya quedado pendiente (si el
  // encargado navega a otra sección antes de que corra el debounce).
  useEffect(() => {
    const store = saveTimers.current;
    return () => {
      Object.keys(store).forEach(k => {
        const p = store[k];
        clearTimeout(p.timer);
        try { p.persist(); } catch { /* best-effort */ }
      });
    };
  }, []);

  // Artículos del "Maestro Recetas Producción" (recipe_masters, tipo=produccion): se pueden
  // controlar en desvíos igual que los insumos, así que hay que poder resolver su nombre acá.
  const [produccionItems, setProduccionItems] = useState<StockItem[]>([]);
  useEffect(() => {
    let active = true;
    (async () => {
      const { data } = await supabase.from('recipe_masters').select('*').eq('tipo', 'produccion').order('name');
      if (active && data) setProduccionItems(data.map((r: any) => ({
        id: r.id, name: r.name, unit: r.unit || 'UN', code: r.code || '', category: 'Producción', cost: r.cost ?? 0, is_active: r.is_active
      })));
    })();
    return () => { active = false; };
  }, []);
  // Catálogo combinado: Maestro de Insumos + Maestro Recetas Producción (deduplicado por id).
  const catalogItems = useMemo(() => {
    const byId = new Map<string, StockItem>();
    [...items, ...produccionItems].forEach(i => { if (!byId.has(i.id)) byId.set(i.id, i); });
    return Array.from(byId.values());
  }, [items, produccionItems]);

  // Vinculación de ventas (nombres del ranking POS) con recetas del maestro
  const canManageAliases = userRole === 'administrador' || userRole === 'dueño';
  const [refreshKey, setRefreshKey] = useState(0);
  // Valor cargado por el encargado (columnas *_enc), por `${date}|${itemId}`, para mostrar las correcciones de Admin
  const [encByKey, setEncByKey] = useState<Record<string, Record<string, number>>>({});
  const [unmatchedSales, setUnmatchedSales] = useState<{ name: string; qty: number }[]>([]);
  // Desglose de venta teórica por insumo: qué productos vendidos suman y cuánto
  const [ventasDetalle, setVentasDetalle] = useState<Record<string, Array<{ product: string; sold: number; perUnit: number; aporte: number }>>>({});
  const [detalleItem, setDetalleItem] = useState<{ id: string; name: string } | null>(null);
  const [productsList, setProductsList] = useState<{ id: string; name: string }[]>([]);
  const [linkChoice, setLinkChoice] = useState<Record<string, string>>({});
  const [showUnmatched, setShowUnmatched] = useState(false);

  // Guarda un alias (nombre del ranking -> producto del maestro) o lo marca como "ignorar"
  // (venta que no consume ningún insumo controlado). Luego recalcula las ventas teóricas.
  const linkSale = async (name: string, productId: string | null, ignore: boolean) => {
    try {
      const { error } = await supabase.from('product_ranking_aliases').upsert(
        { alias_name: name, product_id: productId, ignore }, { onConflict: 'alias_name' }
      );
      if (error) throw error;
      setRefreshKey(k => k + 1);
    } catch (e: any) {
      alert('No se pudo guardar el vínculo. Verificá que exista la tabla product_ranking_aliases.\n\n' + (e?.message || ''));
    }
  };

  // Fetch data
  useEffect(() => {
    const fetchData = async () => {
      if (!selectedBranchId) return;
      setLoading(true);

      const dates = getDatesInRange(viewMode, selectedDate);
      const startDate = dates[0];
      const endDate = dates[dates.length - 1];

      // Fetch monthly controlled items first
      const currentMonth = selectedDate.substring(0, 7);
      const { data: monthlyData } = await supabase
        .from('monthly_controlled_items')
        .select('item_ids')
        .match({ branch_id: selectedBranchId, month: currentMonth })
        .maybeSingle();

      if (monthlyData && monthlyData.item_ids) {
        setLocalControlledItemIds(monthlyData.item_ids);
      } else {
        setLocalControlledItemIds(controlledItemIds);
      }

      // Fetch logs
      const { data: logsData } = await supabase
        .from('inventory_logs')
        .select('*')
        .eq('branch_id', selectedBranchId)
        .gte('date', startDate)
        .lte('date', endDate);

      // Also fetch previous day EF to default EI if needed (only in daily view)
      let prevDayEFs: Record<string, number> = {};
      if (viewMode === 'dia') {
        const prevDate = new Date(selectedDate + 'T12:00:00');
        prevDate.setDate(prevDate.getDate() - 1);
        const prevDateStr = prevDate.toISOString().split('T')[0];
        
        const { data: prevLogs } = await supabase
          .from('inventory_logs')
          .select('item_id, ef')
          .match({ branch_id: selectedBranchId, date: prevDateStr });
        
        if (prevLogs) {
          prevLogs.forEach(log => {
            prevDayEFs[log.item_id] = log.ef;
          });
        }
      }

      if (logsData) {
        const formatted: Record<string, any> = {};
        const encMap: Record<string, Record<string, number>> = {};
        logsData.forEach(log => {
          if (!formatted[log.date]) formatted[log.date] = {};
          // Valor cargado por el encargado (columnas sombra *_enc), para comparar con lo que dejó Admin.
          encMap[`${log.date}|${log.item_id}`] = {
            ei: log.ei_enc, ef: log.ef_enc, compras: log.compras_enc,
            prestamosRecibidos: log.prestamos_recibidos_enc, prestamosEnviados: log.prestamos_enviados_enc,
            consumoPersonal: log.consumo_personal_enc,
          };
          let pEnviados = log.prestamos_enviados || 0;
          let pRecibidos = log.prestamos_recibidos || 0;
          // Legacy check
          if (log.prestamos !== undefined && log.prestamos !== null && log.prestamos !== 0 && !pEnviados && !pRecibidos) {
            if (log.prestamos > 0) {
              pRecibidos = log.prestamos;
            } else {
              pEnviados = Math.abs(log.prestamos);
            }
          }
          formatted[log.date][log.item_id] = {
            ei: log.ei,
            prestamosEnviados: pEnviados,
            prestamosRecibidos: pRecibidos,
            consumoPersonal: log.consumo_personal,
            ef: log.ef,
            ventasTeorico: log.ventas_teorico,
            decomisos: log.decomisos,
            compras: log.compras,
            produccion: log.produccion || 0,
            recupero: log.recupero || 0,
            ventasPersonal: log.ventas_personal || 0,
            touched: (log.touched_fields || '').split(',').filter(Boolean)
          };
        });

        // Apply defaults for current day if EI is 0
        if (viewMode === 'dia' && formatted[selectedDate]) {
          Object.keys(prevDayEFs).forEach(itemId => {
            if (formatted[selectedDate][itemId] && formatted[selectedDate][itemId].ei === 0) {
              formatted[selectedDate][itemId].ei = prevDayEFs[itemId];
            }
          });
        } else if (viewMode === 'dia' && !formatted[selectedDate]) {
          formatted[selectedDate] = {};
          Object.keys(prevDayEFs).forEach(itemId => {
            formatted[selectedDate][itemId] = {
              ei: prevDayEFs[itemId],
              prestamosEnviados: 0,
              prestamosRecibidos: 0,
              consumoPersonal: 0,
              ef: 0,
              ventasTeorico: 0,
              decomisos: 0,
              compras: 0,
              produccion: 0,
              recupero: 0,
              ventasPersonal: 0
            };
          });
        }

        setDailyData(formatted);
        setEncByKey(encMap);
      }

      // Fetch daily_wastage (insumos Y productos) y recetas para descomponer productos en insumos
      const { data: wastageData } = await supabase
        .from('daily_wastage')
        .select('date, reference_id, quantity, type')
        .eq('branch_id', selectedBranchId)
        .gte('date', startDate)
        .lte('date', endDate);

      // ===== RECETAS desde la sección "Recetas" (Gestión Líderes Operativos) =====
      // Fuente de verdad: SOLO los "Platos de la Carta" (op_recipes tipo='carta'). Si un plato
      // lista una receta de Producción/Sucursal (ej. "MILANESA PARA SANDWICH" cód. 800007), se
      // acredita ESE código directo al artículo controlado, pero NO se descompone más. Un plato
      // que contiene otro PLATO de la carta sí se descompone.
      const normN = (s: any) => String(s || '').trim().toUpperCase().replace(/\s+/g, ' ');
      const normC = (c: any) => String(c ?? '').trim();
      const { data: opRecs } = await supabase.from('op_recipes').select('id, tipo, name, code');
      const opRecList = (opRecs as any[]) || [];
      const itemsByRecipeId: Record<string, Array<{ code: string; name: string; quantity: number }>> = {};
      {
        let from = 0; const page = 1000;
        while (true) {
          const { data } = await supabase.from('op_recipe_items').select('recipe_id, code, item_name, quantity').range(from, from + page - 1);
          const chunk = (data as any[]) || [];
          chunk.forEach((it: any) => { (itemsByRecipeId[it.recipe_id] ||= []).push({ code: normC(it.code), name: String(it.item_name || ''), quantity: Number(it.quantity || 0) }); });
          if (chunk.length < page) break;
          from += page;
        }
      }
      const recipeIdByCode: Record<string, string> = {};
      const cartaIdByCode: Record<string, string> = {};
      const cartaIdByName: Record<string, string> = {};
      opRecList.forEach((r: any) => {
        if (r.tipo !== 'carta') return;
        const c = normC(r.code);
        if (c) { cartaIdByCode[c] = r.id; if (!recipeIdByCode[c]) recipeIdByCode[c] = r.id; }
        if (r.name) cartaIdByName[normN(r.name)] = r.id;
      });
      const explodedCache: Record<string, Record<string, { qty: number; name: string }>> = {};
      const explodeRecipe = (recipeId: string, stack: Set<string>): Record<string, { qty: number; name: string }> => {
        if (explodedCache[recipeId]) return explodedCache[recipeId];
        if (stack.has(recipeId)) return {};
        const out: Record<string, { qty: number; name: string }> = {};
        const next = new Set(stack); next.add(recipeId);
        (itemsByRecipeId[recipeId] || []).forEach(ing => {
          const key = ing.code || `@${normN(ing.name)}`;
          if (!out[key]) out[key] = { qty: 0, name: ing.name };
          out[key].qty += ing.quantity;
          const childId = ing.code ? recipeIdByCode[ing.code] : null;
          if (childId && childId !== recipeId) {
            const sub = explodeRecipe(childId, next);
            Object.entries(sub).forEach(([k, v]) => { if (!out[k]) out[k] = { qty: 0, name: v.name }; out[k].qty += v.qty * ing.quantity; });
          }
        });
        if (!stack.size) explodedCache[recipeId] = out;
        return out;
      };
      // Artículos controlados -> ids por código y por nombre (Insumos + Recetas Producción).
      const idsByCode: Record<string, string[]> = {};
      const idsByName: Record<string, string[]> = {};
      [...items, ...produccionItems].forEach((it: any) => {
        const c = normC(it.code);
        if (c) { (idsByCode[c] ||= []); if (!idsByCode[c].includes(it.id)) idsByCode[c].push(it.id); }
        const n = normN(it.name);
        if (n) { (idsByName[n] ||= []); if (!idsByName[n].includes(it.id)) idsByName[n].push(it.id); }
      });
      const targetIds = (code: string, name: string): string[] => {
        const byC = code ? idsByCode[code] : null;
        if (byC && byC.length) return byC;
        const byN = idsByName[normN(name)];
        return (byN && byN.length) ? byN : [];
      };
      // products (para mapear decomisos de 'producto', alias de ventas y el linker) + su receta de carta.
      const { data: productsDataShared } = await supabase.from('products').select('id, name, code');
      const productIdByNameS: Record<string, string> = {};
      const productIdByCodeS: Record<string, string> = {};
      (productsDataShared || []).forEach((p: any) => {
        if (p.name) productIdByNameS[normN(p.name)] = p.id;
        if (normC(p.code) !== '') productIdByCodeS[normC(p.code)] = p.id;
      });
      const ignoredSalesShared = new Set<string>();
      try {
        const { data: aliasData } = await supabase.from('product_ranking_aliases').select('alias_name, product_id, ignore');
        (aliasData || []).forEach((a: any) => {
          if (!a.alias_name) return;
          if (a.ignore) { ignoredSalesShared.add(normN(a.alias_name)); return; }
          if (a.product_id) productIdByNameS[normN(a.alias_name)] = a.product_id;
        });
      } catch (e) { /* alias opcional */ }
      const cartaIdByProductId: Record<string, string> = {};
      (productsDataShared || []).forEach((p: any) => {
        const c = normC(p.code);
        const rid = (c && cartaIdByCode[c]) || cartaIdByName[normN(p.name)];
        if (rid) cartaIdByProductId[p.id] = rid;
      });

      if (wastageData && wastageData.length > 0) {
        // Sumar cantidades de decomiso por insumo + fecha.
        // - type 'insumo': suma directa.
        // - type 'producto': descompone vía receta (cantidad_producto × cantidad_receta por insumo).
        const wastageByDateItem: Record<string, Record<string, number>> = {};
        wastageData.forEach((w: any) => {
          if (!w.reference_id || !w.date) return;
          if (!wastageByDateItem[w.date]) wastageByDateItem[w.date] = {};
          const qty = Number(w.quantity || 0);
          if (w.type === 'producto') {
            // Descomponer el producto usando SOLO su receta de carta (sección Recetas).
            const recipeId = cartaIdByProductId[w.reference_id];
            if (recipeId) {
              const exploded = explodeRecipe(recipeId, new Set());
              Object.entries(exploded).forEach(([key, v]) => {
                const code = key.startsWith('@') ? '' : key;
                targetIds(code, v.name).forEach(tid => {
                  wastageByDateItem[w.date][tid] = (wastageByDateItem[w.date][tid] || 0) + (qty * v.qty);
                });
              });
            }
            // Si el producto no tiene receta de carta cargada, no se puede descomponer: se ignora
          } else {
            // Insumo decomisado directamente
            wastageByDateItem[w.date][w.reference_id] =
              (wastageByDateItem[w.date][w.reference_id] || 0) + qty;
          }
        });

        // Merge into dailyData: el decomiso calculado SOBREESCRIBE el valor (es el total correcto del día)
        const upsertPromises: any[] = [];
        setDailyData(prev => {
          const merged = { ...prev };
          Object.keys(wastageByDateItem).forEach(date => {
            if (!merged[date]) merged[date] = {};
            Object.keys(wastageByDateItem[date]).forEach(itemId => {
              const wastageQty = wastageByDateItem[date][itemId];
              const existing = merged[date][itemId];
              const rounded = Math.round(wastageQty * 1000) / 1000;
              if (!existing) {
                merged[date][itemId] = { ei: 0, prestamosEnviados: 0, prestamosRecibidos: 0, consumoPersonal: 0, ef: 0, ventasTeorico: 0, decomisos: rounded, compras: 0, produccion: 0, recupero: 0, ventasPersonal: 0 };
                upsertPromises.push(
                  supabase.from('inventory_logs').upsert(
                    { branch_id: selectedBranchId, item_id: itemId, date, decomisos: rounded },
                    { onConflict: 'branch_id,item_id,date' }
                  )
                );
              } else if ((existing.decomisos || 0) !== rounded) {
                // El total de Decomisos Diarios es la fuente de verdad: actualizar
                merged[date][itemId] = { ...existing, decomisos: rounded };
                upsertPromises.push(
                  supabase.from('inventory_logs').upsert(
                    { branch_id: selectedBranchId, item_id: itemId, date, decomisos: rounded },
                    { onConflict: 'branch_id,item_id,date' }
                  )
                );
              }
            });
          });
          return merged;
        });
        if (upsertPromises.length > 0 && !isReadOnly) {
          Promise.all(upsertPromises).catch(e => console.warn('Auto-sync decomisos error:', e));
        }
      }

      // ===== VENTAS TEÓRICAS: descomponer el Ranking de Artículos (productos vendidos) en insumos vía receta =====
      try {
        setUnmatchedSales([]);
        setVentasDetalle({});
        const weekNum = getWeekNumber(selectedDate);
        // Traer el ranking de la sucursal para el mes/semana en curso
        const { data: rankingData } = await supabase
          .from('product_rankings')
          .select('product_code, product_name, quantity, week_number, month')
          .eq('branch_id', selectedBranchId)
          .eq('month', currentMonth)
          .eq('week_number', weekNum);

        if (rankingData && rankingData.length > 0) {
          // Lista de productos para el linker de alias (usa los productos ya cargados arriba).
          setProductsList(((productsDataShared || []) as any[]).map(p => ({ id: p.id, name: p.name })).sort((a, b) => String(a.name).localeCompare(String(b.name))));

          // Acumular ventas teóricas por insumo + desglose por producto + ventas sin vincular.
          const theoreticalByItem: Record<string, number> = {};
          // Desglose agrupado por producto (el ranking del POS puede traer el mismo plato en
          // varias líneas —distinto código/botón de caja—; se suman en una sola fila).
          const detailByItem: Record<string, Record<string, { product: string; sold: number; perUnit: number; aporte: number }>> = {};
          const unmatchedMap: Record<string, { name: string; qty: number }> = {};
          rankingData.forEach((rk: any) => {
            const soldQty = Number(rk.quantity || 0);
            // Resolver el producto: PRIMERO por código (dato confiable del POS), luego por nombre/alias.
            const prodId = (normC(rk.product_code) !== '' && productIdByCodeS[normC(rk.product_code)]) || productIdByNameS[normN(rk.product_name)];
            if (!prodId) {
              // No resuelve a NINGÚN producto: se avisa para vincularlo, salvo que esté "ignorar".
              if (!ignoredSalesShared.has(normN(rk.product_name))) {
                const k = normN(rk.product_name);
                if (!unmatchedMap[k]) unmatchedMap[k] = { name: rk.product_name, qty: 0 };
                unmatchedMap[k].qty += soldQty;
              }
              return;
            }
            // Receta de carta del producto (sección Recetas). Sin receta = no consume insumos (ej. bebidas).
            const recipeId = cartaIdByProductId[prodId];
            if (!recipeId) return;
            const exploded = explodeRecipe(recipeId, new Set());
            Object.entries(exploded).forEach(([key, v]) => {
              const code = key.startsWith('@') ? '' : key;
              const aporte = soldQty * v.qty;
              targetIds(code, v.name).forEach(tid => {
                theoreticalByItem[tid] = (theoreticalByItem[tid] || 0) + aporte;
                if (aporte !== 0) {
                  const bucket = (detailByItem[tid] = detailByItem[tid] || {});
                  const pk = normN(rk.product_name);
                  if (!bucket[pk]) bucket[pk] = { product: rk.product_name, sold: 0, perUnit: v.qty, aporte: 0 };
                  bucket[pk].sold += soldQty;
                  bucket[pk].aporte += aporte;
                }
              });
            });
          });
          // Cada desglose: pasar a lista y ordenar de mayor a menor aporte
          const detailArr: Record<string, Array<{ product: string; sold: number; perUnit: number; aporte: number }>> = {};
          Object.keys(detailByItem).forEach(id => { detailArr[id] = Object.values(detailByItem[id]).sort((a, b) => b.aporte - a.aporte); });
          setVentasDetalle(detailArr);
          setUnmatchedSales(Object.values(unmatchedMap).filter(u => u.qty !== 0).sort((a, b) => b.qty - a.qty));

          // Asignar el total de la semana al PRIMER día de la semana en el Control de Stock
          const weekDates = getDatesInRange('semana', selectedDate);
          const firstDay = weekDates[0];
          const vtUpserts: any[] = [];
          setDailyData(prev => {
            const merged = { ...prev };
            if (!merged[firstDay]) merged[firstDay] = {};
            Object.keys(theoreticalByItem).forEach(itemId => {
              const vt = Math.round(theoreticalByItem[itemId] * 1000) / 1000;
              const existing = merged[firstDay][itemId];
              if (!existing) {
                merged[firstDay][itemId] = { ei: 0, prestamosEnviados: 0, prestamosRecibidos: 0, consumoPersonal: 0, ef: 0, ventasTeorico: vt, decomisos: 0, compras: 0, produccion: 0, recupero: 0, ventasPersonal: 0 };
              } else if ((existing.ventasTeorico || 0) !== vt) {
                merged[firstDay][itemId] = { ...existing, ventasTeorico: vt };
              } else {
                return;
              }
              if (!isReadOnly) {
                vtUpserts.push(
                  supabase.from('inventory_logs').upsert(
                    { branch_id: selectedBranchId, item_id: itemId, date: firstDay, ventas_teorico: vt },
                    { onConflict: 'branch_id,item_id,date' }
                  )
                );
              }
            });
            return merged;
          });
          if (vtUpserts.length > 0) Promise.all(vtUpserts).catch(e => console.warn('Auto-sync ventas teóricas error:', e));
        }
      } catch (e) { console.warn('Error calculando ventas teóricas:', e); }

      // Fetch week closures
      const { data: closures } = await supabase
        .from('inventory_week_closures')
        .select('week_number, item_id')
        .match({ branch_id: selectedBranchId, month: currentMonth });
      
      if (closures) {
        const closureMap: Record<string, boolean> = {};
        closures.forEach(c => {
          closureMap[`${selectedBranchId}-${currentMonth}-${c.week_number}-${c.item_id}`] = true;
        });
        setClosedWeeks(closureMap);
      }

      setLoading(false);
    };

    fetchData();
  }, [selectedBranchId, selectedDate, viewMode, refreshKey]);

  // Persistencia en base de una celda. Se separa de la actualización optimista para poder
  // "debouncear" la escritura (ver updateItemData): así, si el encargado teclea 2 → 24 → 240,
  // se guarda UNA sola vez el valor final en vez de un upsert por tecla.
  const persistItemData = async (
    id: string,
    field: string,
    value: number,
    targetDate: string,
    nextDayStr: string,
    touchedForSave: string[],
    nextTouchedForSave: string[]
  ) => {
    if (isReadOnly) return;

    // Map frontend field to DB column
    const columnMap: Record<string, string> = {
      ei: 'ei',
      prestamosEnviados: 'prestamos_enviados',
      prestamosRecibidos: 'prestamos_recibidos',
      consumoPersonal: 'consumo_personal',
      ef: 'ef',
      ventasTeorico: 'ventas_teorico',
      decomisos: 'decomisos',
      compras: 'compras',
      produccion: 'produccion',
      recupero: 'recupero',
      ventasPersonal: 'ventas_personal'
    };

    const dbField = columnMap[field];
    if (!dbField) return;

    // Guarda una fila de inventory_logs de forma resiliente: si la base rechaza la
    // columna touched_fields (42703 = columna inexistente), reintenta sin ella para
    // que el dato igual se guarde. Devuelve el error final (o null).
    const upsertLog = async (payload: Record<string, any>) => {
      let { error } = await supabase
        .from('inventory_logs')
        .upsert(payload, { onConflict: 'branch_id,item_id,date' });
      if (error && (error as any).code === '42703' && 'touched_fields' in payload) {
        const { touched_fields, ...rest } = payload;
        ({ error } = await supabase
          .from('inventory_logs')
          .upsert(rest, { onConflict: 'branch_id,item_id,date' }));
      }
      return error;
    };

    // Save current field
    const saveErr = await upsertLog({
      branch_id: selectedBranchId,
      item_id: id,
      date: targetDate,
      [dbField]: value,
      touched_fields: touchedForSave.join(',')
    });
    if (saveErr) {
      console.warn('inventory_logs upsert error:', saveErr);
      const code = (saveErr as any).code;
      const msg = (saveErr as any).message || '';
      if (code === '23503') {
        setSaveError('Este artículo es del Maestro Recetas Producción y todavía no se puede guardar acá: falta correr la migración de base de datos (inventory_logs_item_fk.sql). Hasta entonces lo que cargues no se guarda.');
      } else {
        // Mostramos el error real (código + mensaje) para poder diagnosticar al instante.
        setSaveError(`No se pudo guardar el último valor. Error de la base: ${code || 's/código'} — ${msg}`);
      }
    } else {
      setSaveError(null);
    }

    // If EF was updated, also update EI of next day in DB
    if (field === 'ef') {
       await upsertLog({
         branch_id: selectedBranchId,
         item_id: id,
         date: nextDayStr,
         ei: value,
         touched_fields: nextTouchedForSave.join(',')
       });
    }

    // Guardar además el valor cargado por el ENCARGADO en una columna sombra (*_enc), para
    // poder mostrar "encargado vs admin vs diferencia" en Control de Desvíos. El valor que
    // manda para los cálculos sigue siendo la columna principal (la que corrige Admin).
    // Best-effort: si las columnas *_enc todavía no existen, no rompe el guardado normal.
    const ENC_SHADOW = new Set(['ei', 'ef', 'compras', 'prestamos_recibidos', 'prestamos_enviados', 'consumo_personal']);
    if (ENC_SHADOW.has(dbField)) {
      supabase.from('inventory_logs').upsert(
        { branch_id: selectedBranchId, item_id: id, date: targetDate, [`${dbField}_enc`]: value },
        { onConflict: 'branch_id,item_id,date' }
      ).then(({ error }) => { if (error) console.warn('No se pudo guardar el valor del encargado (columna *_enc):', error.message); });
    }
  };

  const updateItemData = (id: string, field: string, value: number, targetDate: string = selectedDate) => {
    if (isReadOnly) return;
    // Check if week is closed
    const currentWeekNum = getWeekNumber(targetDate);
    const closureKey = `${selectedBranchId}-${targetDate.substring(0, 7)}-${currentWeekNum}-${id}`;
    if (closedWeeks[closureKey]) {
      alert("Este insumo ya está cerrado para esta semana y no puede ser modificado.");
      return;
    }

    // Determine the next period start to carry over EF -> EI
    let nextDayStr: string;
    if (viewMode === 'semana') {
      // El inicio de la próxima semana (8, 15, 22, o primer día del mes siguiente)
      const d = new Date(targetDate + 'T12:00:00');
      const dom = d.getDate();
      const monthStr = targetDate.substring(0, 7);
      const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
      if (dom === 1) nextDayStr = `${monthStr}-08`;
      else if (dom === 8) nextDayStr = `${monthStr}-15`;
      else if (dom === 15) nextDayStr = `${monthStr}-22`;
      else {
        // Última semana: la EF pasa al primer día del mes siguiente
        const nm = new Date(d.getFullYear(), d.getMonth() + 1, 1);
        nextDayStr = `${nm.getFullYear()}-${String(nm.getMonth() + 1).padStart(2, '0')}-01`;
      }
      void lastDay;
    } else {
      const nextDay = new Date(targetDate + 'T12:00:00');
      nextDay.setDate(nextDay.getDate() + 1);
      nextDayStr = nextDay.toISOString().split('T')[0];
    }

    // Optimistic update (inmediato: la UI y los cálculos responden a cada tecla)
    let touchedForSave: string[] = [];
    let nextTouchedForSave: string[] = [];
    setDailyData(prev => {
      const existing = prev[targetDate]?.[id] || { ei: 0, prestamosEnviados: 0, prestamosRecibidos: 0, consumoPersonal: 0, ef: 0, ventasTeorico: 0, decomisos: 0, compras: 0, produccion: 0, recupero: 0, ventasPersonal: 0, touched: [] };
      const prevTouched: string[] = existing.touched || [];
      const newTouched = prevTouched.includes(field) ? prevTouched : [...prevTouched, field];
      touchedForSave = newTouched;
      const currentDayData = {
        ...existing,
        [field]: value,
        touched: newTouched
      };

      const newState = {
        ...prev,
        [targetDate]: {
          ...(prev[targetDate] || {}),
          [id]: currentDayData
        }
      };

      // If we updated EF, update EI of next day
      if (field === 'ef') {
        const nextExisting = newState[nextDayStr]?.[id] || { ei: 0, prestamosEnviados: 0, prestamosRecibidos: 0, consumoPersonal: 0, ef: 0, ventasTeorico: 0, decomisos: 0, compras: 0, produccion: 0, recupero: 0, ventasPersonal: 0, touched: [] };
        const nextTouched: string[] = nextExisting.touched || [];
        const nextTouchedNew = nextTouched.includes('ei') ? nextTouched : [...nextTouched, 'ei'];
        nextTouchedForSave = nextTouchedNew;
        newState[nextDayStr] = {
          ...(newState[nextDayStr] || {}),
          [id]: {
            ...nextExisting,
            ei: value,
            touched: nextTouchedNew
          }
        };
      }

      return newState;
    });

    // Persistencia DEBOUNCED por celda: se cancela el guardado pendiente y se reprograma, de
    // modo que al base llega UN solo upsert con el valor final. Antes cada tecla disparaba un
    // upsert async y, si llegaban desordenados, quedaba guardado un valor viejo (ej.: 24 en
    // lugar de 240). Se captura el valor/estado de ESTE llamado para guardarlo luego.
    const timerKey = `${targetDate}|${id}|${field}`;
    const prevPending = saveTimers.current[timerKey];
    if (prevPending) clearTimeout(prevPending.timer);
    const persist = () => {
      delete saveTimers.current[timerKey];
      void persistItemData(id, field, value, targetDate, nextDayStr, touchedForSave, nextTouchedForSave);
    };
    saveTimers.current[timerKey] = { timer: setTimeout(persist, 450), persist };
  };

  // Helper to get dates for a week or month
  const getDatesInRange = (mode: 'semana' | 'mes', baseDate: string) => {
    const dates: string[] = [];
    const date = new Date(baseDate + 'T12:00:00');
    const year = date.getFullYear();
    const month = date.getMonth();
    const lastDay = new Date(year, month + 1, 0).getDate();
    const selectedMonthStr = baseDate.substring(0, 7);

    if (mode === 'semana') {
      const dayOfMonth = date.getDate();
      let start = 1, end = 7;
      if (dayOfMonth >= 8 && dayOfMonth <= 14) { start = 8; end = 14; }
      else if (dayOfMonth >= 15 && dayOfMonth <= 21) { start = 15; end = 21; }
      else if (dayOfMonth >= 22) { start = 22; end = lastDay; }

      for (let i = start; i <= end; i++) {
        dates.push(`${selectedMonthStr}-${String(i).padStart(2, '0')}`);
      }
    } else {
      for (let i = 1; i <= lastDay; i++) {
        dates.push(`${selectedMonthStr}-${String(i).padStart(2, '0')}`);
      }
    }
    return dates;
  };

  const calculateCMVReal = (itemId: string) => {
    if (viewMode === 'dia') {
      const data = dailyData[selectedDate]?.[itemId] || { ei: 0, prestamosEnviados: 0, prestamosRecibidos: 0, consumoPersonal: 0, ef: 0, ventasTeorico: 0, decomisos: 0, compras: 0, produccion: 0, recupero: 0, ventasPersonal: 0 };
      const extra = isAlmacen ? (data.produccion || 0) - (data.recupero || 0) - (data.ventasPersonal || 0) : 0;
      return data.ei + data.compras + data.prestamosRecibidos - data.prestamosEnviados - data.decomisos - data.consumoPersonal - data.ef + extra;
    } else if (viewMode === 'semana') {
      // Modelo semanal: todo el registro vive en el primer día de la semana
      const dates = getDatesInRange('semana', selectedDate);
      const wk = dailyData[dates[0]]?.[itemId] || { ei: 0, prestamosEnviados: 0, prestamosRecibidos: 0, consumoPersonal: 0, ef: 0, ventasTeorico: 0, decomisos: 0, compras: 0, produccion: 0, recupero: 0, ventasPersonal: 0 };
      // Decomisos del período (vienen de otros módulos, repartidos por día)
      const totals = getPeriodTotals(itemId, dates);
      const extra = isAlmacen ? (wk.produccion || 0) - (wk.recupero || 0) - (wk.ventasPersonal || 0) : 0;
      return wk.ei + wk.compras + wk.prestamosRecibidos - wk.prestamosEnviados - totals.decomisos - wk.consumoPersonal - wk.ef + extra;
    } else {
      const dates = getDatesInRange(viewMode, selectedDate);
      const totals = dates.reduce((acc, d) => {
        const data = dailyData[d]?.[itemId];
        if (data) {
          acc.compras += data.compras;
          acc.prestamosEnviados += data.prestamosEnviados || 0;
          acc.prestamosRecibidos += data.prestamosRecibidos || 0;
          acc.consumoPersonal += data.consumoPersonal;
          acc.decomisos += data.decomisos;
          acc.ventasTeorico += data.ventasTeorico;
          acc.produccion += data.produccion || 0;
          acc.recupero += data.recupero || 0;
          acc.ventasPersonal += data.ventasPersonal || 0;
        }
        return acc;
      }, { compras: 0, prestamosEnviados: 0, prestamosRecibidos: 0, consumoPersonal: 0, decomisos: 0, ventasTeorico: 0, produccion: 0, recupero: 0, ventasPersonal: 0 });

      // Mes: EI = EI de la semana 1 (inicio del mes); EF = EF de la última semana cargada
      // (final del mes). Los flujos (compras, préstamos, consumo, venta teórica, decomisos)
      // se suman del mes.
      const monthStr = selectedDate.substring(0, 7);
      const ei = dailyData[`${monthStr}-01`]?.[itemId]?.ei || 0;
      const weekStarts = ['01', '08', '15', '22'];
      let ef = 0;
      for (let i = weekStarts.length - 1; i >= 0; i--) {
        const v = dailyData[`${monthStr}-${weekStarts[i]}`]?.[itemId]?.ef;
        if (v !== undefined && v !== null) { ef = v; break; }
      }
      const extra = isAlmacen ? (totals.produccion || 0) - (totals.recupero || 0) - (totals.ventasPersonal || 0) : 0;
      return ei + totals.compras + totals.prestamosRecibidos - totals.prestamosEnviados - totals.decomisos - totals.consumoPersonal - ef + extra;
    }
  };

  const controlledItems = catalogItems.filter(item => localControlledItemIds.includes(item.id));

  // Helper to get totals for a specific period
  const getPeriodTotals = (itemId: string, dates: string[]) => {
    return dates.reduce((acc, date) => {
      const data = dailyData[date]?.[itemId];
      if (data) {
        acc.compras += data.compras;
        acc.prestamosEnviados += data.prestamosEnviados || 0;
        acc.prestamosRecibidos += data.prestamosRecibidos || 0;
        acc.consumoPersonal += data.consumoPersonal;
        acc.decomisos += data.decomisos;
        acc.ventasTeorico += data.ventasTeorico;
        acc.produccion += data.produccion || 0;
        acc.recupero += data.recupero || 0;
        acc.ventasPersonal += data.ventasPersonal || 0;
      }
      return acc;
    }, { compras: 0, prestamosEnviados: 0, prestamosRecibidos: 0, consumoPersonal: 0, decomisos: 0, ventasTeorico: 0, produccion: 0, recupero: 0, ventasPersonal: 0 });
  };

  const isCurrentWeekClosed = (itemId: string) => {
    if (viewMode !== 'semana') return false;
    const currentWeekNum = getWeekNumber(selectedDate);
    const closureKey = `${selectedBranchId}-${selectedDate.substring(0, 7)}-${currentWeekNum}-${itemId}`;
    return closedWeeks[closureKey] || false;
  };

  const handleCloseWeek = async (itemId: string, itemName: string) => {
    if (isReadOnly) { alert('Tu rol tiene acceso de SOLO LECTURA. No podés modificar datos en este módulo.'); return; }
    if (!selectedBranchId) return;
    const currentMonth = selectedDate.substring(0, 7);
    const currentWeekNum = getWeekNumber(selectedDate);
    const closureKey = `${selectedBranchId}-${currentMonth}-${currentWeekNum}-${itemId}`;

    if (window.confirm(`¿Está seguro de que desea cerrar el stock de ${itemName} para la SEMANA ${currentWeekNum} de ${currentMonth}? Una vez cerrado, los datos no podrán ser modificados.`)) {
      const { error } = await supabase
        .from('inventory_week_closures')
        .upsert({
          branch_id: selectedBranchId,
          month: currentMonth,
          week_number: currentWeekNum,
          item_id: itemId
        }, { onConflict: 'branch_id,month,week_number,item_id' });

      if (!error) {
        setClosedWeeks(prev => ({ ...prev, [closureKey]: true }));
        alert(`Stock de ${itemName} cerrado exitosamente para la semana ${currentWeekNum}.`);
      } else {
        console.error('Error closing week:', error);
        alert(`Error al cerrar el insumo. Es posible que falte la columna 'item_id' en la tabla 'inventory_week_closures'. 
        
Para solucionar esto, ejecute:
ALTER TABLE inventory_week_closures ADD COLUMN item_id TEXT;
ALTER TABLE inventory_week_closures DROP CONSTRAINT IF EXISTS inventory_week_closures_branch_id_month_week_number_key;
ALTER TABLE inventory_week_closures ADD UNIQUE (branch_id, month, week_number, item_id);`);
      }
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      className="space-y-6"
    >
      {saveError && (
        <div className="flex items-start gap-2 bg-amber-500/10 border border-amber-500/40 rounded-lg px-4 py-2.5">
          <Info size={15} className="text-amber-600 mt-0.5 shrink-0" />
          <span className="text-[11px] font-bold text-amber-700 dark:text-amber-400 leading-snug">{saveError}</span>
          <button onClick={() => setSaveError(null)} className="ml-auto text-amber-600 hover:text-amber-800 shrink-0"><X size={14} /></button>
        </div>
      )}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <div className="bg-brand-500/10 p-2 text-brand-500 border border-brand-500/20 rounded">
            <Package size={20} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-xl font-bold text-text-main uppercase tracking-tight">
                Control Stock {viewMode === 'semana' ? 'Semanal' : 'Mensual'} {activeBranch ? `• ${activeBranch.name}` : '(CONSOLIDADO)'}
              </h2>
            </div>
            <p className="text-text-dim text-[10px] font-bold uppercase tracking-widest">
              {isAdmin ? "PANEL DE ADMINISTRACIÓN" : "PANEL DE ENCARGADO: CARGA OPERATIVA"}
            </p>
          </div>
        </div>
        
        <div className="flex items-center gap-3">
          <div className="flex bg-bg-sidebar p-1 rounded border border-border-dim gap-1">
             <button 
              onClick={() => setViewMode('mes')}
              className={cn("px-3 py-1 text-[9px] font-black uppercase tracking-widest rounded transition-all", viewMode === 'mes' ? "bg-brand-500 text-black" : "text-text-dim hover:text-text-main")}
             >Mes</button>
             {[1, 2, 3, 4].map(w => {
               const day = w === 1 ? '01' : w === 2 ? '08' : w === 3 ? '15' : '22';
               const dateStr = `${selectedDate.substring(0, 7)}-${day}`;
               const isActive = viewMode === 'semana' && getWeekNumber(selectedDate) === w;
               const closureKey = `${selectedBranchId}-${selectedDate.substring(0, 7)}-${w}`;
               const isClosed = closedWeeks[closureKey];
               
               return (
                 <button 
                  key={w}
                  onClick={() => {
                    setViewMode('semana');
                    setSelectedDate(dateStr);
                  }}
                  className={cn(
                    "px-4 py-1 text-[8px] font-black uppercase tracking-widest rounded transition-all relative", 
                    isActive ? "bg-brand-500 text-black shadow-lg shadow-brand-500/10" : "text-text-dim hover:text-text-main hover:bg-bg-accent"
                  )}
                 >
                   SEMANA {w}
                   {isClosed && (
                     <div className={cn("absolute -top-1 -right-1 w-1.5 h-1.5 rounded-full bg-red-500 border border-bg-sidebar")} />
                   )}
                 </button>
               );
             })}
          </div>
          <div className="flex items-center gap-2 bg-bg-sidebar border border-border-dim rounded px-3 py-1.5 shadow-inner">
            <CalendarDays size={14} className="text-brand-500" />
            <input 
              type="month" 
              value={selectedDate.substring(0, 7)}
              onChange={(e) => {
                const newMonth = e.target.value; // YYYY-MM
                if (!newMonth) return;
                // Mantener la semana activa: usar el día de inicio de la semana actual en el nuevo mes
                const currentDay = selectedDate.substring(8, 10);
                const weekDay = ['01', '08', '15', '22'].includes(currentDay) ? currentDay : '01';
                setSelectedDate(`${newMonth}-${weekDay}`);
              }}
              className="bg-transparent text-[10px] font-black text-text-main outline-none uppercase font-mono"
            />
          </div>
        </div>
      </div>

      {/* Ventas del ranking que no se pudieron vincular a una receta (no suman venta teórica) */}
      {!isAlmacen && canManageAliases && unmatchedSales.length > 0 && (
        <div className="bg-amber-500/10 border border-amber-500/40 rounded overflow-hidden">
          <button onClick={() => setShowUnmatched(v => !v)}
            className="w-full px-4 py-3 flex items-center justify-between hover:bg-amber-500/10 transition-all">
            <div className="flex items-center gap-2 text-amber-600">
              <Info size={15} />
              <span className="text-[11px] font-black uppercase tracking-widest">
                {unmatchedSales.length} venta(s) sin vincular a una receta
              </span>
              <span className="text-[9px] font-bold text-amber-600/70 normal-case tracking-normal hidden sm:inline">
                · no suman venta teórica hasta vincularlas
              </span>
            </div>
            <span className="text-[10px] font-black text-amber-600">{showUnmatched ? 'OCULTAR' : 'VER / VINCULAR'}</span>
          </button>
          {showUnmatched && (
            <div className="border-t border-amber-500/30 divide-y divide-amber-500/20 max-h-80 overflow-y-auto">
              {unmatchedSales.map(u => (
                <div key={u.name} className="px-4 py-2.5 flex flex-col md:flex-row md:items-center gap-2">
                  <div className="flex-1 min-w-0">
                    <span className="text-[11px] font-bold text-text-main">{u.name}</span>
                    <span className="text-[9px] font-mono text-text-dim ml-2">({u.qty} u. vendidas)</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <select
                      value={linkChoice[u.name] || ''}
                      onChange={(e) => setLinkChoice(prev => ({ ...prev, [u.name]: e.target.value }))}
                      className="bg-bg-accent border border-border-dim rounded px-2 py-1 text-[10px] text-text-main outline-none max-w-[220px]">
                      <option value="">— Vincular a producto… —</option>
                      {productsList.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                    <button
                      disabled={!linkChoice[u.name]}
                      onClick={() => linkSale(u.name, linkChoice[u.name], false)}
                      className="bg-emerald-500 text-black px-3 py-1 rounded text-[9px] font-black uppercase disabled:opacity-40 hover:bg-emerald-600 transition-all">
                      Vincular
                    </button>
                    <button
                      onClick={() => linkSale(u.name, null, true)}
                      title="Esta venta no consume ningún insumo controlado (ej. bebidas). No volverá a avisar."
                      className="bg-bg-accent border border-border-dim text-text-dim px-3 py-1 rounded text-[9px] font-black uppercase hover:text-text-main transition-all">
                      Ignorar
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Correcciones de Administración vs. lo que cargó el encargado (para que el encargado las vea) */}
      {!isAlmacen && viewMode === 'semana' && (() => {
        const weekTargetDate = getDatesInRange('semana', selectedDate)[0];
        const fields: [string, string][] = [['ei', 'EI'], ['compras', 'Compras'], ['prestamosRecibidos', 'P. Recib.'], ['prestamosEnviados', 'P. Enviad.'], ['consumoPersonal', 'Consumo Pers.'], ['ef', 'EF']];
        const diffs: Array<{ insumo: string; label: string; enc: number; admin: number; diff: number }> = [];
        controlledItems.forEach(item => {
          const cur = dailyData[weekTargetDate]?.[item.id];
          const enc = encByKey[`${weekTargetDate}|${item.id}`];
          if (!cur || !enc) return;
          fields.forEach(([f, label]) => {
            const e = (enc as any)[f];
            if (e === null || e === undefined) return;
            const a = (cur as any)[f] || 0;
            const diff = (Number(a) || 0) - (Number(e) || 0);
            if (Math.abs(diff) > 0.001) diffs.push({ insumo: item.name, label, enc: Number(e) || 0, admin: Number(a) || 0, diff });
          });
        });
        if (diffs.length === 0) return null;
        const fmt = (n: number) => n.toLocaleString('es-AR', { maximumFractionDigits: 3 });
        return (
          <div className="bg-amber-500/10 border border-amber-500/40 rounded-lg overflow-hidden">
            <div className="px-4 py-2 flex items-center gap-2 border-b border-amber-500/30">
              <Info size={14} className="text-amber-600" />
              <span className="text-[10px] font-black uppercase tracking-widest text-amber-600">{diffs.length} corrección(es) de Administración sobre tu carga</span>
              <span className="text-[8px] font-bold text-amber-600/70 normal-case tracking-normal hidden sm:inline">· para los cálculos vale el valor de Admin</span>
            </div>
            <div className="max-h-40 overflow-y-auto divide-y divide-amber-500/20">
              {diffs.map((d, i) => (
                <div key={i} className="px-4 py-1.5 flex flex-wrap items-center gap-x-4 gap-y-0.5 text-[10px]">
                  <span className="font-black uppercase text-text-main min-w-[140px]">{d.insumo}</span>
                  <span className="font-bold uppercase text-text-dim w-20">{d.label}</span>
                  <span className="font-mono text-text-dim">Cargaste: <span className="font-black text-text-main">{fmt(d.enc)}</span></span>
                  <span className="font-mono text-text-dim">Admin: <span className="font-black text-text-main">{fmt(d.admin)}</span></span>
                  <span className={cn("font-mono font-black", d.diff > 0 ? "text-emerald-600" : "text-red-500")}>Dif: {d.diff > 0 ? '+' : ''}{fmt(d.diff)}</span>
                </div>
              ))}
            </div>
          </div>
        );
      })()}

      <div className="bg-bg-sidebar border border-border-dim rounded overflow-hidden shadow-2xl relative">
        {loading && (
          <div className="absolute inset-0 bg-black/20 backdrop-blur-[1px] z-50 flex items-center justify-center">
            <Loader2 className="text-brand-500 animate-spin" size={32} />
          </div>
        )}
        <div className="overflow-x-auto pb-4 custom-scrollbar">
          <table className="w-full border-collapse min-w-[1400px] text-[10px]">
            <thead>
              <tr className="bg-bg-accent border-b border-border-dim text-text-dim text-left uppercase font-bold">
                <th className="px-6 py-4 w-64 sticky left-0 bg-bg-accent z-10 tracking-widest uppercase">Insumo</th>
                <th className="px-4 py-4 text-center tracking-widest bg-brand-500/5">EI</th>
                <th className="px-4 py-4 text-center tracking-widest bg-emerald-500/5">Compras</th>
                {isAlmacen && <th className="px-4 py-4 text-center tracking-widest bg-emerald-500/5">Producción (IG O)</th>}
                <th className="px-4 py-4 text-center tracking-widest bg-brand-500/5">{isAlmacen ? 'Devolución Sucursales' : 'P. Recibidos'}</th>
                <th className="px-4 py-4 text-center tracking-widest bg-brand-500/5">{isAlmacen ? 'Envíos a Sucursal (EG)' : 'P. Enviados'}</th>
                <th className="px-4 py-4 text-center tracking-widest bg-orange-500/5">{isAlmacen ? 'Consumo (EG 9)' : 'Consumo Pers.'}</th>
                {isAlmacen && <th className="px-4 py-4 text-center tracking-widest bg-red-500/5">Recupero EGR</th>}
                {isAlmacen && <th className="px-4 py-4 text-center tracking-widest bg-red-500/5">Ventas Pers. (EG C)</th>}
                {isAlmacen && <th className="px-4 py-4 text-center tracking-widest bg-red-500/5">Decomisos (EG 8)</th>}
                {!isAlmacen && <th className="px-4 py-4 text-center tracking-widest bg-purple-500/5">Ventas Teo.</th>}
                {!isAlmacen && <th className="px-4 py-4 text-center tracking-widest bg-red-500/5">Decomisos</th>}
                <th className="px-4 py-4 text-center tracking-widest bg-brand-500/5">EF Real</th>
                <th className="px-4 py-4 text-center tracking-widest bg-teal-500/5 text-teal-600">EF Teó.</th>
                {!isAlmacen && <th className="px-4 py-4 text-center font-black text-brand-500 bg-brand-500/5 tracking-widest">CMV REAL</th>}
                <th className="px-4 py-4 text-left font-black text-brand-500 tracking-widest border-l border-border-dim/20">
                  DESVÍO
                  <span className="block text-[7px] font-bold text-text-dim/70 normal-case tracking-normal">EF Real − EF Teórica</span>
                </th>
                <th className="px-4 py-4 text-left font-black text-brand-500 tracking-widest">
                  DESVÍO %
                  <span className="block text-[7px] font-bold text-text-dim/70 normal-case tracking-normal">(EF Real − EF Teórica) / EF Teórica × 100</span>
                </th>
                <th className="px-6 py-4 text-right sticky right-0 bg-bg-accent z-20 border-l border-border-dim/20 w-40">Cierre</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-dim">
              {controlledItems.map((item) => {
                let data;
                let weekTargetDate = selectedDate;
                if (viewMode === 'dia') {
                  data = dailyData[selectedDate]?.[item.id] || { ei: 0, prestamosEnviados: 0, prestamosRecibidos: 0, consumoPersonal: 0, ef: 0, ventasTeorico: 0, decomisos: 0, compras: 0, produccion: 0, recupero: 0, ventasPersonal: 0 };
                } else if (viewMode === 'semana') {
                  // Modelo semanal: toda la carga de la semana vive en el primer día de la semana
                  const dates = getDatesInRange('semana', selectedDate);
                  weekTargetDate = dates[0];
                  const wk = dailyData[weekTargetDate]?.[item.id] || { ei: 0, prestamosEnviados: 0, prestamosRecibidos: 0, consumoPersonal: 0, ef: 0, ventasTeorico: 0, decomisos: 0, compras: 0, produccion: 0, recupero: 0, ventasPersonal: 0 };
                  // Decomisos y ventas teóricas se acumulan de todo el período (vienen de otros módulos)
                  const totals = getPeriodTotals(item.id, dates);
                  data = { ...wk, decomisos: totals.decomisos, ventasTeorico: totals.ventasTeorico };
                } else {
                  // Vista mes: resumen (solo lectura), suma del período
                  const dates = getDatesInRange('mes', selectedDate);
                  const totals = getPeriodTotals(item.id, dates);
                  // En el mes, EI = primer día con datos, EF = último día con datos
                  const weekStarts = ['01', '08', '15', '22'];
                  const monthStr = selectedDate.substring(0, 7);
                  const eiVal = dailyData[`${monthStr}-01`]?.[item.id]?.ei || 0;
                  let efVal = 0;
                  for (let i = weekStarts.length - 1; i >= 0; i--) {
                    const v = dailyData[`${monthStr}-${weekStarts[i]}`]?.[item.id]?.ef;
                    if (v !== undefined && v !== null) { efVal = v; break; }
                  }
                  data = { ei: eiVal, ef: efVal, ...totals };
                }
                
                const cmvReal = calculateCMVReal(item.id);
                // Existencia Final Teórica = lo que DEBERÍA quedar según todos los movimientos.
                //  · Almacén (no vende): EF Teó = EI + compras + producción + devolución − envíos
                //    − consumo − recupero − ventas pers. − decomisos  (= EF real + CMV real).
                //  · Sucursal: EF Teó = EF real + (CMV real − venta teórica).
                const efRealVal = data.ef || 0;
                const efTeoricaVal = isAlmacen ? (efRealVal + cmvReal) : (efRealVal + (cmvReal - data.ventasTeorico));
                // DESVÍO = EF Real − EF Teórica  (sobrante > 0, faltante < 0), para ambos.
                const desvio = efRealVal - efTeoricaVal;
                const isSummary = viewMode === 'mes';
                const isItemLocked = isCurrentWeekClosed(item.id);
                // La EI solo es editable en la Semana 1 (o vista día). En semanas 2/3/4 viene del EF anterior.
                const eiEditable = isAlmacen || viewMode === 'dia' || (viewMode === 'semana' && getWeekNumber(selectedDate) === 1);

                return (
                  <tr key={item.id} className="hover:bg-bg-accent/50 transition-colors group text-[11px]">
                    <td className="px-6 py-4 sticky left-0 bg-bg-sidebar group-hover:bg-bg-accent/50 z-10 border-r border-border-dim/20">
                      <div className="flex flex-col">
                        <span className="font-black text-text-main uppercase">{item.name}</span>
                        <span className="text-[9px] text-text-dim uppercase font-bold opacity-60">{item.unit}</span>
                      </div>
                    </td>
                    
                    {/* EI: editable solo en Semana 1; en 2/3/4 viene del EF anterior */}
                    <StockInputCell 
                      value={data.ei} 
                      onChange={val => updateItemData(item.id, 'ei', val, weekTargetDate)}
                      touched={data.touched?.includes('ei')}
                      disabled={isSummary || isItemLocked || !eiEditable} 
                      className="bg-brand-500/5 font-bold"
                    />

                    {/* Compras (Editable for all if in daily view) */}
                    <StockInputCell 
                      value={data.compras} 
                      onChange={val => updateItemData(item.id, 'compras', val, weekTargetDate)}
                      touched={data.touched?.includes('compras')}
                      disabled={isSummary || isItemLocked} 
                      className="bg-emerald-500/5"
                    />

                    {/* Producción (ingreso) - solo Centro de Producción */}
                    {isAlmacen && (
                      <StockInputCell 
                        value={data.produccion} 
                        onChange={val => updateItemData(item.id, 'produccion', val, weekTargetDate)}
                        touched={data.touched?.includes('produccion')}
                        disabled={isSummary || isItemLocked} 
                        className="bg-emerald-500/5"
                      />
                    )}

                    {/* Préstamos Recibidos */}
                    <StockInputCell 
                      value={data.prestamosRecibidos} 
                      onChange={val => updateItemData(item.id, 'prestamosRecibidos', val, weekTargetDate)}
                      touched={data.touched?.includes('prestamosRecibidos')}
                      disabled={isSummary || isItemLocked}
                      className="bg-brand-500/5"
                    />

                    {/* Préstamos Enviados */}
                    <StockInputCell 
                      value={data.prestamosEnviados} 
                      onChange={val => updateItemData(item.id, 'prestamosEnviados', val, weekTargetDate)}
                      touched={data.touched?.includes('prestamosEnviados')}
                      disabled={isSummary || isItemLocked}
                      className="bg-brand-500/5"
                    />

                    {/* Consumo Pers. (Encargado) */}
                    <StockInputCell 
                      value={data.consumoPersonal} 
                      onChange={val => updateItemData(item.id, 'consumoPersonal', val, weekTargetDate)}
                      touched={data.touched?.includes('consumoPersonal')}
                      disabled={isSummary || isItemLocked}
                    />

                    {/* Recupero (egreso) - solo Centro de Producción */}
                    {isAlmacen && (
                      <StockInputCell 
                        value={data.recupero} 
                        onChange={val => updateItemData(item.id, 'recupero', val, weekTargetDate)}
                        touched={data.touched?.includes('recupero')}
                        disabled={isSummary || isItemLocked}
                        className="bg-red-500/5"
                      />
                    )}

                    {/* Ventas al Personal (egreso) - solo Centro de Producción */}
                    {isAlmacen && (
                      <StockInputCell 
                        value={data.ventasPersonal} 
                        onChange={val => updateItemData(item.id, 'ventasPersonal', val, weekTargetDate)}
                        touched={data.touched?.includes('ventasPersonal')}
                        disabled={isSummary || isItemLocked}
                        className="bg-red-500/5"
                      />
                    )}

                    {/* Decomisos (Read-only) - en Almacén va ANTES de EF */}
                    {isAlmacen && (
                      <StockInputCell 
                        value={data.decomisos} 
                        onChange={val => updateItemData(item.id, 'decomisos', val)}
                        touched={data.touched?.includes('decomisos')}
                        disabled={true}
                        className="bg-red-500/5"
                      />
                    )}

                    {/* Ventas Teo (Read-only) - va ANTES de EF en sucursales */}
                    {!isAlmacen && (
                      <StockInputCell
                        value={data.ventasTeorico}
                        onChange={val => updateItemData(item.id, 'ventasTeorico', val)}
                        touched={data.touched?.includes('ventasTeorico')}
                        disabled={true}
                        className="bg-purple-500/5"
                        extra={viewMode === 'semana' && (ventasDetalle[item.id]?.length ? (
                          <button onClick={() => setDetalleItem({ id: item.id, name: item.name })}
                            title="Ver qué productos vendidos suman esta venta teórica"
                            className="mt-1 mx-auto flex items-center gap-1 text-[8px] font-black uppercase text-purple-500 hover:text-purple-400 transition-colors">
                            <Info size={9} /> Ver detalle
                          </button>
                        ) : null)}
                      />
                    )}

                    {/* Decomisos (Read-only) - va ANTES de EF en sucursales */}
                    {!isAlmacen && (
                      <StockInputCell
                        value={data.decomisos}
                        onChange={val => updateItemData(item.id, 'decomisos', val)}
                        touched={data.touched?.includes('decomisos')}
                        disabled={true}
                        className="bg-red-500/5"
                      />
                    )}

                    {/* EF Real (Encargado) */}
                    <StockInputCell
                      value={data.ef}
                      onChange={val => updateItemData(item.id, 'ef', val, weekTargetDate)}
                      touched={data.touched?.includes('ef')}
                      disabled={isSummary || isItemLocked}
                    />

                    {/* EF Teórica (calculada, no editable): lo que DEBERÍA quedar de existencia final. */}
                    <td className="px-2 py-4 bg-teal-500/5 text-center">
                      <span className="inline-block w-16 mx-auto font-mono text-[10px] font-bold text-teal-600" title="Existencia Final Teórica (calculada automáticamente)">
                        {efTeoricaVal.toLocaleString('es-AR', { maximumFractionDigits: 3 })}
                      </span>
                    </td>

                    {/* CMV REAL Result - oculto en Centro de Producción (no vende) */}
                    {!isAlmacen && (
                      <td className="px-4 py-4 bg-brand-500/5 border-x border-brand-500/10 text-center font-mono font-black text-text-main">
                        {cmvReal.toFixed(1)}
                      </td>
                    )}

                    {/* DESVÍO Result */}
                    <td className="px-4 py-4 text-left border-l border-border-dim/20">
                       <span className={cn(
                         "px-2 py-0.5 rounded font-mono font-black",
                         Math.abs(desvio) < 2 ? "bg-emerald-500/10 text-emerald-500" : "bg-red-500/10 text-red-500"
                       )}>
                         {desvio > 0 ? '+' : ''}{desvio.toFixed(1)}
                       </span>
                    </td>

                    {/* DESVÍO % = (EF Real − EF Teórica) / EF Teórica × 100  (sucursal y almacén). */}
                    {(() => {
                      const base = efTeoricaVal;
                      const desvioPct = base !== 0 ? (desvio / base) * 100 : null;
                      return (
                        <td className="px-4 py-4 text-left">
                          {desvioPct === null ? (
                            <span className="text-text-dim font-mono font-black px-2 py-0.5">—</span>
                          ) : (
                            <span className={cn(
                              "px-2 py-0.5 rounded font-mono font-black",
                              Math.abs(desvioPct) < 5 ? "bg-emerald-500/10 text-emerald-500" : "bg-red-500/10 text-red-500"
                            )}>
                              {desvioPct > 0 ? '+' : ''}{desvioPct.toFixed(1)}%
                            </span>
                          )}
                        </td>
                      );
                    })()}

                    {/* Week Closure Action */}
                    <td className="px-6 py-4 text-right sticky right-0 bg-bg-sidebar group-hover:bg-bg-accent/50 z-10 border-l border-border-dim/20 font-bold">
                      {viewMode === 'semana' && (
                        isCurrentWeekClosed(item.id) ? (
                          <div className="flex flex-col items-end opacity-50">
                            <span className="text-[8px] font-black uppercase text-red-500">INSUMO</span>
                            <span className="text-[10px] font-black uppercase text-red-500">CERRADO</span>
                          </div>
                        ) : (
                          <button 
                            onClick={() => handleCloseWeek(item.id, item.name)}
                            className="bg-brand-500 text-black px-3 py-1.5 rounded text-[8px] font-black uppercase tracking-widest hover:bg-brand-600 transition-all shadow-lg shadow-brand-500/10 whitespace-nowrap"
                          >
                            Cerrar Semana
                          </button>
                        )
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {!isAlmacen && (
        <div className="p-6 bg-bg-accent border border-border-dim rounded shadow-lg">
          <div className="flex items-center gap-4 text-text-dim">
            <Info size={20} className="text-brand-500" />
            <div>
              <p className="text-[10px] uppercase font-black tracking-widest text-text-main">Fórmula CMV Mensual</p>
              <p className="text-[9px] uppercase font-bold tracking-tight italic opacity-70 mt-1">
                CMV = EI + Compras + Préstamos Recibidos - Préstamos Enviados - Consumo Personal - Decomisos - EF
              </p>
            </div>
          </div>
        </div>
        )}

        <div className="bg-brand-500/5 border border-brand-500/20 p-6 rounded-lg flex items-center justify-between">
          <div>
            <p className="text-[9px] font-black text-brand-500 uppercase tracking-widest">
              {viewMode === 'semana' ? `Estado Cierre Semana ${getWeekNumber(selectedDate)}` : 'Estado del Cierre'}
            </p>
            <p className="text-xs font-bold text-text-main mt-1 uppercase">
              {viewMode === 'semana' ? "CIERRES INDIVIDUALES POR INSUMO" : "ESTADO DEL CONTROL MENSUAL"}
            </p>
          </div>
          {isAdmin && viewMode === 'mes' && (
            <button className="bg-brand-500 text-black px-6 py-3 rounded text-[10px] font-black uppercase tracking-widest hover:bg-brand-600 transition-all shadow-xl shadow-brand-500/10">
              Cerrar Mes y Validar
            </button>
          )}
        </div>
      </div>

      {/* Modal: detalle de venta teórica (qué productos vendidos suman) */}
      <AnimatePresence>
        {detalleItem && (
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 z-[100] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
            onClick={() => setDetalleItem(null)}>
            <motion.div
              initial={{ scale: 0.95, y: 10 }} animate={{ scale: 1, y: 0 }} exit={{ scale: 0.95, opacity: 0 }}
              onClick={(e) => e.stopPropagation()}
              className="bg-bg-sidebar border border-border-dim rounded-xl shadow-2xl w-full max-w-lg max-h-[80vh] flex flex-col overflow-hidden">
              <div className="px-5 py-4 border-b border-border-dim flex items-start justify-between bg-purple-500/5">
                <div>
                  <p className="text-[9px] font-black uppercase tracking-widest text-purple-500">Detalle de Venta Teórica</p>
                  <h3 className="text-sm font-black text-text-main uppercase">{detalleItem.name}</h3>
                  <p className="text-[9px] font-bold text-text-dim uppercase tracking-widest mt-0.5">
                    {activeBranch?.name} · Semana {getWeekNumber(selectedDate)} · {selectedDate.substring(0, 7)}
                  </p>
                </div>
                <button onClick={() => setDetalleItem(null)} className="text-text-dim hover:text-text-main"><X size={18} /></button>
              </div>
              <div className="overflow-y-auto">
                {(() => {
                  const det = ventasDetalle[detalleItem.id] || [];
                  const total = det.reduce((s, d) => s + d.aporte, 0);
                  if (det.length === 0) return <div className="py-10 text-center text-text-dim text-[11px] font-black uppercase">Sin productos vendidos que usen este insumo esta semana.</div>;
                  return (
                    <table className="w-full text-left border-collapse">
                      <thead className="sticky top-0 bg-bg-accent">
                        <tr className="text-[8px] font-black uppercase text-text-dim tracking-widest">
                          <th className="px-4 py-2">Producto vendido</th>
                          <th className="px-3 py-2 text-right">Vendidas</th>
                          <th className="px-3 py-2 text-right">× receta</th>
                          <th className="px-4 py-2 text-right">Aporte</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border-dim/30">
                        {det.map((d, i) => (
                          <tr key={i} className="text-[10px] hover:bg-bg-accent/20">
                            <td className="px-4 py-2 font-bold text-text-main">{d.product}</td>
                            <td className="px-3 py-2 text-right font-mono text-text-dim">{d.sold}</td>
                            <td className="px-3 py-2 text-right font-mono text-text-dim">{d.perUnit}</td>
                            <td className="px-4 py-2 text-right font-mono font-black text-text-main">{(Math.round(d.aporte * 1000) / 1000).toLocaleString('es-AR')}</td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr className="bg-purple-500/10 border-t-2 border-purple-500/40 text-[11px]">
                          <td className="px-4 py-2.5 font-black uppercase text-purple-500" colSpan={3}>Total Venta Teórica</td>
                          <td className="px-4 py-2.5 text-right font-mono font-black text-purple-500">{(Math.round(total * 1000) / 1000).toLocaleString('es-AR')}</td>
                        </tr>
                      </tfoot>
                    </table>
                  );
                })()}
              </div>
              <div className="px-5 py-2.5 border-t border-border-dim bg-bg-accent/30">
                <p className="text-[8px] font-bold text-text-dim uppercase tracking-widest">
                  Aporte = Vendidas × cantidad del insumo por unidad (según la receta). El total es lo que ves en la columna Ventas Teo.
                </p>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

function StockInputCell({ value, onChange, disabled, className, touched, extra }: { value: number, onChange: (val: number) => void, disabled?: boolean, className?: string, touched?: boolean, extra?: any }) {
  // text guarda EXACTAMENTE lo que hay en el campo. '' = vacío (placeholder gris); '0' = cero cargado (negrita)
  // Si el campo fue "tocado" (guardado), un 0 se muestra como '0' en negrita aunque venga de la base.
  const [text, setText] = useState<string>(value === 0 ? (touched ? '0' : '') : String(value));
  const [focused, setFocused] = useState(false);
  const [zeroTyped, setZeroTyped] = useState(!!touched && value === 0);

  useEffect(() => {
    if (!focused) {
      if (value === 0) setText((zeroTyped || touched) ? '0' : '');
      else { setText(String(value)); setZeroTyped(false); }
    }
  }, [value, focused, zeroTyped, touched]);

  const hasValue = text !== '';

  return (
    <td className={cn("px-2 py-4", disabled ? "bg-bg-accent/30" : "bg-bg-sidebar", className)}>
      <input 
        type="number"
        step="0.001"
        value={text}
        onFocus={() => setFocused(true)}
        onBlur={() => { setFocused(false); }}
        onChange={e => {
          const raw = e.target.value;
          setText(raw);
          const isZero = raw !== '' && parseFloat(raw.replace(',', '.')) === 0;
          setZeroTyped(isZero);
          const parsed = raw === '' ? 0 : parseFloat(raw);
          onChange(isNaN(parsed) ? 0 : parsed);
        }}
        placeholder="0.000"
        disabled={disabled}
        className={cn(
          "w-16 mx-auto block bg-transparent border border-border-dim/50 rounded py-1 px-1 text-center text-[10px] font-mono focus:border-brand-500 outline-none transition-colors",
          hasValue ? "text-text-main font-bold" : "text-text-dim",
          disabled && "opacity-70 cursor-not-allowed border-none font-bold"
        )}
      />
      {extra}
    </td>
  );
}
