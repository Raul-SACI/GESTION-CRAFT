/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
// ──────────────────────────────────────────────────────────────────────────
// Motor de Flujo de Caja automático desde el diario de asientos de TANGO.
//
// Toma las filas del reporte "detalle de comprobantes de tesorería" (un asiento =
// varias filas con mismo N_INTERNO, DEBE/HABER por cuenta) y arma el MonthData que
// consume MonthlyCashFlowView, más los saldos por canal para el control de Contaduría.
//
// Reglas (ver mapeo cuenta → flujo):
//  - CANAL: los 7 medios con saldo visible (Caja Central + bancos + Mercado Pago).
//  - INFO: medios informativos (Tarjeta, Cheques diferidos): no restan al originarse;
//          el egreso entra cuando impactan en un canal (línea propia).
//  - RUBRO: contrapartida que define a qué rubro del flujo imputar.
//  - IGNORAR: cuentas que no son flujo de fondos (ventas por sucursal, IVA, provisiones…).
//
//  canal + rubro        → movimiento del flujo (signo por DEBE/HABER del canal).
//  canal + canal        → pase interno (mueve saldos, no el neto).
//  canal + informativo  → pago de tarjeta / débito de cheque → egreso (línea propia).
//  gasto + informativo  → consumo con tarjeta / emisión de cheque: NO es flujo neto.
//  canal + (ignorado)   → "Sin Clasificar" (mueve el saldo igual, queda a revisar).
// ──────────────────────────────────────────────────────────────────────────

export interface TangoRow {
  N_INTERNO?: any; FECHA?: any; COD_CTA?: any; DESC_CTA?: any;
  DEBE?: any; HABER?: any; LEYENDA?: any; CONCEPTO?: any; N_COMP?: any;
}

export interface Rubro { nombre: string; total: number; dias: Record<number, number>; }
export interface Seccion { titulo: string; rubros: Rubro[]; total: number; }
export interface MonthData {
  month: string;
  resumen: Record<string, Record<number, number> & { __total?: number }>;
  resumenTotales: Record<string, number>;
  secciones: Seccion[];
  dias: number[];
}

export type Clase = 'CANAL' | 'INFO' | 'RUBRO' | 'IGNORAR';
export type Nat = 'OP-ING' | 'OP-EGR' | 'NOOP-ING' | 'INV' | 'FIN' | '';
export interface Clasif { clase: Clase; destino: string; nat: Nat; }

// Títulos de sección — alineados con flujoDeSeccion de MonthlyCashFlowView para que
// la clasificación operativo / no operativo salga correcta sin reconfigurar nada.
export const SEC = {
  saldo: 'SALDO INICIAL POR CANAL',
  opIng: 'Ingresos Operativos',
  opEgr: 'Egresos Operativos',
  noopIng: 'Ingresos No Operativos',
  inv: 'Inversiones No Operativas',
  fin: 'Financiación',
  sinClas: 'Sin Clasificar (a revisar)',
};

// ── Clasificador de cuentas (mismo criterio que el Excel de mapeo validado) ──
export function clasificarCuenta(codRaw: any, descRaw: any): Clasif {
  const cod = String(codRaw == null ? '' : codRaw).trim();
  const desc = String(descRaw == null ? '' : descRaw).trim();
  const R = (destino: string, nat: Nat): Clasif => ({ clase: 'RUBRO', destino, nat });
  const IG: Clasif = { clase: 'IGNORAR', destino: '(no es flujo)', nat: '' };

  // 7 CANALES (único medio con saldo visible)
  if (cod === '1110101') return { clase: 'CANAL', destino: 'Caja Central', nat: '' };
  if (cod === '1110401') return { clase: 'CANAL', destino: 'Banco Santander', nat: '' };
  if (cod === '1110501') return { clase: 'CANAL', destino: 'Banco BBVA', nat: '' };
  if (cod === '1110502') return { clase: 'CANAL', destino: 'Banco Ciudad', nat: '' };
  if (cod === '1110504') return { clase: 'CANAL', destino: 'Banco Nación', nat: '' };
  if (cod === '1110505') return { clase: 'CANAL', destino: 'Banco Macro', nat: '' };
  if (/^11106\d\d$/.test(cod)) return { clase: 'CANAL', destino: 'Mercado Pago', nat: '' };

  // Cajas chicas de sucursal: NO son canal; su rendición a Caja Central es el ingreso efectivo.
  if (/^11102\d\d$/.test(cod)) return R('Ingreso efectivo Caja Central (rendiciones)', 'OP-ING');

  // MEDIOS INFORMATIVOS (tarjeta + cheques diferidos)
  if (cod === '2134300') return { clase: 'INFO', destino: 'Tarjeta de Crédito', nat: '' };
  if (cod === '1111101') return { clase: 'INFO', destino: 'Cheques Diferidos (Santander)', nat: '' };
  if (cod === '1111201') return { clase: 'INFO', destino: 'Cheques Diferidos (BBVA)', nat: '' };

  // Colocaciones financieras
  if (cod === '1120201') return R('Plazo Fijo (colocación/rescate)', 'INV');
  if (cod === '1120301') return R('Fondo Común de Inversión', 'INV');

  // Cuentas a cobrar = contrapartida de ingresos cuando entra la plata al banco
  if (cod === '11302021' || cod === '1130201' || cod === '1130202') return R('Ingresos Tarjetas', 'OP-ING');
  if (cod === '1130204') return R('Ingresos Pedidos Ya', 'OP-ING');
  if (/^11302(03|05|06|07)$/.test(cod)) return R('Ingresos Mercado Pago', 'OP-ING');
  if (cod === '1130101') return R('Ingresos Efectivo (Ventas)', 'OP-ING');

  // Ventas / recaudación por sucursal: NO van directo (entran por rendición a Caja Central)
  if (/^6000\d{3}$/.test(cod)) return IG;
  if (cod === '4110100' || cod === '4110200' || cod === '4110300' || cod === '4120200' || cod === '4120300') return R('Ingresos Efectivo (Ventas)', 'OP-ING');
  if (cod === '4120100') return R('Otros Ingresos - Acuerdos Comerciales', 'OP-ING');
  if (cod === '4120400' || cod === '4120500' || cod === '4120600' || cod === '4120700') return R('Otros Ingresos no Operativos', 'NOOP-ING');
  if (cod === '4120800' || cod === '4120900') return R('Rendimientos financieros (FCI/MP)', 'NOOP-ING');
  if (cod === '4121000') return R('Venta de Bien de Uso', 'NOOP-ING');
  if (cod === '2124100') return R('Otros Ingresos - Acuerdos Comerciales', 'OP-ING');
  if (cod === '99999999') return R('Aportes de Socios en Efectivo', 'FIN');
  if (cod === '99999991') return R('Honorarios Socios', 'OP-EGR');

  // Préstamos (financiamiento) y dividendos
  if (/^21341\d\d$/.test(cod) || cod === '2134200' || cod === '2134000') return R('Préstamos (' + desc.replace(/prestamos? a pagar/i, '').replace(/préstamo a pagar/i, '').trim() + ')', 'FIN');
  if (cod === '2130600' || cod === '5121300') return R('Dividendos', 'FIN');

  // Gastos operativos
  if (cod === '5120300' || cod === '2110400') return R('Alquileres y Expensas', 'OP-EGR');
  if (cod === '5120600' || cod === '2110500') return R('Comisiones Socios Sucursales', 'OP-EGR');
  if (cod === '5130100') return R('Luz', 'OP-EGR');
  if (cod === '5130101') return R('Agua', 'OP-EGR');
  if (cod === '5130200') return R('Gas', 'OP-EGR');
  if (cod === '5150401') return R('Telefonía e Internet', 'OP-EGR');
  if (cod === '5123100') return R('Software', 'OP-EGR');
  if (cod === '5131100' || cod === '5131200' || cod === '5131300' || cod === '5121800') return R('Servicios Varios / Limpieza', 'OP-EGR');
  if (cod === '5110600' || cod === '2133300' || cod === '5110200') return R('Sueldos', 'OP-EGR');
  if (cod === '5110601' || cod === '2133301') return R('Variables', 'OP-EGR');
  if (cod === '5131000') return R('Gastos Viáticos', 'OP-EGR');
  if (cod === '5150500' || cod === '2130900') return R('Honorarios profesionales', 'OP-EGR');
  if (cod === '5110100' || /^21305\d\d$/.test(cod) || cod === '2130100' || cod === '2130200' || cod === '2130300' || cod === '2132200' || cod === '2131700' || cod === '2131800' || cod === '2131900' || cod === '2132000') return R('F931 / Cargas Sociales / Seguros laborales', 'OP-EGR');
  if (cod === '5110400' || cod === '2131600') return R('Salud Pública', 'OP-EGR');
  if (cod === '5110500' || cod === '2132100') return R('Sindicato', 'OP-EGR');
  if (cod === '5110300' || cod === '5110700' || cod === '2133000' || cod === '2133100' || cod === '2133200') return R('SAC / Vacaciones', 'OP-EGR');
  if (cod === '5122100') return R('Indemnizaciones', 'OP-EGR');
  if (cod === '5130300' || cod === '5150510') return R('Consumo personal / Gastos Civil', 'OP-EGR');
  if (cod === '2110100' || cod === '2110200' || cod === '2110300' || cod === '1150101' || cod === '51801' || cod === '5112000' || cod === '5112100' || cod === '5112200' || cod === '5113000' || cod === '5160100') return R('Proveedores', 'OP-EGR');
  if (cod === '5120700' || cod === '5121400' || cod === '5121000') return R('Gastos Bancarios (comisiones e impuestos)', 'OP-EGR');
  if (cod === '5120800' || cod === '5120900') return R('Gastos Payway/Getnet', 'OP-EGR');
  if (cod === '5122200' || cod === '5122201' || cod === '5122300') return R('Gastos Bancarios (comisiones e impuestos)', 'OP-EGR');
  if (cod === '2131500' || cod === '2131400') return R('Pago de Planes AFIP', 'OP-EGR');
  if (cod === '5140600') return R('Impuesto Automotor', 'OP-EGR');
  if (cod === '5140900' || cod === '2131200' || cod === '5140700') return R('Impuestos Municipales', 'OP-EGR');
  if (cod === '5141100' || cod === '2122000' || /^2122[1-4]00$/.test(cod)) return R('Impuestos Provinciales (IIBB)', 'OP-EGR');
  if (cod === '5140200' || cod === '5140500') return R('Impuesto al Cheque / Déb-Créd', 'OP-EGR');
  if (cod === '5140300' || cod === '5140400' || cod === '5140800' || cod === '5141000' || cod === '5140100' || cod === '2131300' || cod === '2123000' || cod === '2123100' || cod === '2124200' || cod === '2130400' || cod === '2130800' || cod === '5121100') return R('Impuestos y Tasas', 'OP-EGR');
  if (cod === '5122000') return R('Gastos de Mantenimiento y Reparación', 'OP-EGR');
  if (cod === '5122500') return R('Mantenimiento de Bienes de Uso', 'OP-EGR');
  if (cod === '5150100') return R('Gastos de Informática y accesorios', 'OP-EGR');
  if (cod === '5130900') return R('Gastos Indumentaria', 'OP-EGR');
  if (cod === '5121500') return R('Gastos Marketing', 'OP-EGR');
  if (cod === '5150300') return R('Librería', 'OP-EGR');
  if (cod === '5130400' || cod === '5130600' || cod === '5130700' || cod === '5122600') return R('Movilidad, Fletes, Viáticos, Cadete', 'OP-EGR');
  if (cod === '5150200') return R('Legales', 'OP-EGR');
  if (cod === '5130500') return R('Gastos Bazar', 'OP-EGR');
  if (cod === '5130800') return R('Gastos Descartables', 'OP-EGR');
  if (cod === '5122700' || cod === '5123000') return R('Patentes y Seguros', 'OP-EGR');
  if (cod === '5121700' || cod === '5150400' || cod === '5121600' || cod === '5121900' || cod === '5120100' || cod === '5122800' || cod === '5150600') return R('Generales - Muestras', 'OP-EGR');
  if (cod === '5173000') return R('Devoluciones a Clientes', 'OP-EGR');
  if (cod === '2130700') return R('Sueldos', 'OP-EGR');

  // Inversión (obras, equipamiento, otras marcas)
  if (/^515050[1-9]$/.test(cod)) {
    if (cod === '5150505' || cod === '5150506' || cod === '5150507') return R('Otras Marcas (' + desc.trim() + ')', 'INV');
    return R('Gastos de Obra (' + desc.replace(/gastos? de obra/i, '').replace(/gastos? obra/i, '').trim() + ')', 'INV');
  }
  if (cod === '1160401') return R('Compra de Bienes de Uso', 'INV');

  // No es flujo de fondos (devengo / impositivas sufridas / provisiones / resultados)
  if (/^114\d{4}$/.test(cod)) return IG;
  if (/^11(4|7)\d{4}$/.test(cod)) return IG;
  if (/^1146\d\d\d$/.test(cod)) return IG;
  if (/^116\d{4}$/.test(cod)) return IG;
  if (/^212\d{4}$/.test(cod)) return IG;
  if (cod === '5120200' || cod === '5120400' || cod === '5120500' || cod === '5121200' || cod === '5122900' || /^517\d{4}$/.test(cod) || cod === '5172000') return IG;
  if (cod === '88888888888') return IG;
  if (cod === '1140101' || cod === '1140201' || cod === '2131000' || cod === '2131100') return IG;
  // Cuentas de dinero no-canal: la app las ignora (Francés, Fondo Fijo, Valores, Caja Obra, ME, etc.)
  if (['1110503', '1110901', '1110701', '1110801', '1111401', '1120101', '1110301', '1111001'].includes(cod)) return IG;
  if (/^115\d{4}$/.test(cod)) return R('Otros / Anticipos y préstamos al personal', 'OP-EGR');

  // Fallback: a revisar (se trata como ignorado pero se marca en el resultado)
  return { clase: 'IGNORAR', destino: '(sin mapear — revisar)', nat: '' };
}

const num = (v: any): number => {
  if (v == null || v === '') return 0;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[^\d.-]/g, ''));
  return isNaN(n) ? 0 : n;
};

// Excel serial (o Date, o 'YYYY-MM-DD') → día del mes (1..31). 0 si no se puede.
function diaDeFecha(f: any): number {
  if (f == null || f === '') return 0;
  if (typeof f === 'number') {
    const d = new Date(Math.round((f - 25569) * 86400 * 1000));
    return d.getUTCDate();
  }
  const d = new Date(f);
  return isNaN(d.getTime()) ? 0 : d.getUTCDate();
}

export interface InformativoSaldo { medio: string; inicial: number; movimiento: number; final: number; }
export interface CuentaVista { cod: string; desc: string; clase: Clase; destino: string; nat: Nat; override: boolean; }
export type Overrides = Record<string, { clase: Clase; destino: string; nat: Nat }>;
export interface ResultadoTango {
  monthData: MonthData;
  saldosCanal: { canal: string; inicial: number; movimiento: number; final: number }[];
  informativos: InformativoSaldo[];
  sinClasificar: number;
  sinMapear: { cod: string; desc: string }[];
  cuentas: CuentaVista[];
  asientos: number;
}

// Agrega un monto a (seccion, rubro, dia) dentro del acumulador de secciones.
type SecAcc = Record<string, Record<string, Record<number, number>>>;
function add(acc: SecAcc, seccion: string, rubro: string, dia: number, monto: number) {
  (acc[seccion] ||= {});
  (acc[seccion][rubro] ||= {});
  acc[seccion][rubro][dia] = (acc[seccion][rubro][dia] || 0) + monto;
}

/**
 * Construye el flujo del mes a partir de las filas del diario de TANGO.
 * @param rows filas del reporte (objetos con COD_CTA, DEBE, HABER, FECHA, N_INTERNO…)
 * @param saldosIniciales saldo inicial por canal (nombre de canal → monto). Opcional.
 * @param month 'AAAA-MM'
 */
export function construirFlujoTango(
  rows: TangoRow[],
  saldosIniciales: Record<string, number>,
  month: string,
  opts?: { saldosInfoIniciales?: Record<string, number>; overrides?: Overrides },
): ResultadoTango {
  const saldosInfoIniciales = opts?.saldosInfoIniciales || {};
  const overrides = opts?.overrides || {};

  // Agrupar por asiento
  const asientos: Record<string, TangoRow[]> = {};
  for (const r of rows) {
    const n = r.N_INTERNO;
    if (n == null || n === '') continue;
    (asientos[String(n)] ||= []).push(r);
  }

  const secAcc: SecAcc = {};
  const canalMov: Record<string, number> = {};
  const informativoMov: Record<string, number> = {}; // variación del mes (tarjeta/cheques)
  const sinMapearSet = new Map<string, string>();
  const cuentasSet = new Map<string, CuentaVista>();
  const diasSet = new Set<number>();
  let sinClasificar = 0;

  // Clasificación de cada cuenta: primero el override de Contaduría, luego el mapeo base.
  const clasifDe = (r: TangoRow): Clasif => {
    const cod = String(r.COD_CTA == null ? '' : r.COD_CTA).trim();
    const ov = overrides[cod];
    const c: Clasif = ov ? { clase: ov.clase, destino: ov.destino, nat: ov.nat } : clasificarCuenta(r.COD_CTA, r.DESC_CTA);
    if (cod && !cuentasSet.has(cod)) {
      cuentasSet.set(cod, { cod, desc: String(r.DESC_CTA ?? '').trim(), clase: c.clase, destino: c.destino, nat: c.nat, override: !!ov });
    }
    return c;
  };
  const netoDe = (r: TangoRow) => num(r.DEBE) - num(r.HABER);

  for (const ls of Object.values(asientos)) {
    const dia = diaDeFecha(ls[0].FECHA) || 1;
    diasSet.add(dia);

    const canales = ls.filter(l => clasifDe(l).clase === 'CANAL');
    const infos = ls.filter(l => clasifDe(l).clase === 'INFO');
    const rubrosLegs = ls.filter(l => clasifDe(l).clase === 'RUBRO');
    const ignorados = ls.filter(l => clasifDe(l).clase === 'IGNORAR');

    // Registrar cuentas sin mapear (fallback)
    for (const l of ignorados) {
      const c = clasifDe(l);
      if (c.destino.includes('sin mapear')) sinMapearSet.set(String(l.COD_CTA).trim(), String(l.DESC_CTA).trim());
    }

    // Saldos por canal: SIEMPRE sumar el neto de cada canal (para que el control cierre).
    for (const l of canales) {
      const c = clasifDe(l);
      canalMov[c.destino] = (canalMov[c.destino] || 0) + netoDe(l);
    }
    // Movimiento de informativos (deuda pendiente): HABER - DEBE (HABER sube deuda).
    for (const l of infos) {
      const c = clasifDe(l);
      informativoMov[c.destino] = (informativoMov[c.destino] || 0) + (num(l.HABER) - num(l.DEBE));
    }

    const netoCanal = canales.reduce((a, l) => a + netoDe(l), 0);

    // 1) Sin canal: consumo con tarjeta / emisión de cheque / recaudación / devengado → NO es flujo neto.
    if (canales.length === 0) continue;

    // 2) Pase interno: 2+ canales y nada que imputar.
    if (canales.length >= 2 && rubrosLegs.length === 0 && infos.length === 0) continue;

    // 3) Contrapartidas a imputar: rubros + informativos (pago de tarjeta / débito de cheque).
    const contras = [...rubrosLegs, ...infos];
    if (contras.length === 0) {
      // canal + solo ignorados → sin contrapartida clara. El saldo ya se movió arriba.
      // Se rutea por el signo real para que el neto cierre contra el movimiento de canal.
      if (netoCanal >= 0) add(secAcc, SEC.opIng, 'Sin clasificar (ingreso)', dia, netoCanal);
      else add(secAcc, SEC.sinClas, 'Sin clasificar', dia, Math.abs(netoCanal));
      sinClasificar += Math.abs(netoCanal);
      continue;
    }

    // Repartir el neto del canal entre las contrapartidas por su peso, enrutando cada
    // porción por su DIRECCIÓN real (entra = ingreso / sale = egreso) y por su naturaleza.
    const pesoTot = contras.reduce((a, l) => a + Math.abs(netoDe(l)), 0) || 1;
    for (const l of contras) {
      const porcion = netoCanal * (Math.abs(netoDe(l)) / pesoTot);
      const entra = porcion >= 0; // el canal recibió plata = ingreso
      const mag = Math.abs(porcion);
      if (mag < 0.001) continue;
      const c = clasifDe(l);
      if (c.clase === 'INFO') {
        const esTarjeta = c.destino.startsWith('Tarjeta');
        if (!entra) add(secAcc, SEC.opEgr, esTarjeta ? 'Pago de Tarjeta' : 'Pago de cheques diferidos', dia, mag);
        else add(secAcc, SEC.opIng, esTarjeta ? 'Reintegro Tarjeta' : 'Reintegro cheques diferidos', dia, mag);
        continue;
      }
      const grupo = c.nat === 'INV' ? 'inv' : c.nat === 'FIN' ? 'fin' : c.nat === 'NOOP-ING' ? 'noop' : 'op';
      if (entra) {
        if (grupo === 'op') add(secAcc, SEC.opIng, c.destino, dia, mag);
        else add(secAcc, SEC.noopIng, c.destino + (grupo === 'fin' ? ' (ingreso)' : ''), dia, mag);
      } else {
        if (grupo === 'op') add(secAcc, SEC.opEgr, c.destino, dia, mag);
        else if (grupo === 'fin') add(secAcc, SEC.fin, c.destino, dia, mag);
        else add(secAcc, SEC.inv, c.destino, dia, mag); // inv y noop hacia afuera
      }
    }
  }

  const dias = Array.from(diasSet).sort((a, b) => a - b);
  const firstDay = dias[0] || 1;

  // Armar secciones (orden fijo)
  const ordenSec = [SEC.saldo, SEC.opIng, SEC.opEgr, SEC.noopIng, SEC.inv, SEC.fin, SEC.sinClas];
  const secciones: Seccion[] = [];

  // Sección de saldo inicial por canal
  const canales7 = ['Caja Central', 'Banco Santander', 'Banco BBVA', 'Banco Ciudad', 'Banco Nación', 'Banco Macro', 'Mercado Pago'];
  const saldoRubros: Rubro[] = canales7.map(cn => {
    const ini = saldosIniciales[cn] || 0;
    return { nombre: cn, total: ini, dias: { [firstDay]: ini } };
  });
  secciones.push({ titulo: SEC.saldo, rubros: saldoRubros, total: saldoRubros.reduce((a, r) => a + r.total, 0) });

  for (const titulo of ordenSec) {
    if (titulo === SEC.saldo) continue;
    const rubrosObj = secAcc[titulo];
    if (!rubrosObj) continue;
    const rubros: Rubro[] = Object.entries(rubrosObj).map(([nombre, diasMap]) => {
      const total = Object.values(diasMap).reduce((a, v) => a + v, 0);
      return { nombre, total, dias: diasMap };
    }).filter(r => Math.abs(r.total) > 0.001).sort((a, b) => Math.abs(b.total) - Math.abs(a.total));
    if (rubros.length) secciones.push({ titulo, rubros, total: rubros.reduce((a, r) => a + r.total, 0) });
  }

  // Resumen (KPIs de arriba)
  const totIng = (secAcc[SEC.opIng] ? Object.values(secAcc[SEC.opIng]) : [])
    .concat(secAcc[SEC.noopIng] ? Object.values(secAcc[SEC.noopIng]) : [])
    .reduce((a, dm) => a + Object.values(dm).reduce((x, v) => x + v, 0), 0);
  const totEgr = [SEC.opEgr, SEC.inv, SEC.fin, SEC.sinClas]
    .flatMap(s => secAcc[s] ? Object.values(secAcc[s]) : [])
    .reduce((a, dm) => a + Object.values(dm).reduce((x, v) => x + Math.abs(v), 0), 0);
  const saldoIni = saldoRubros.reduce((a, r) => a + r.total, 0);
  const resumenTotales: Record<string, number> = {
    'saldo inicial': saldoIni,
    'total ingresos': totIng,
    'total egresos': totEgr,
    'neto': totIng - totEgr,
    'acumulado': saldoIni + totIng - totEgr,
  };

  const monthData: MonthData = { month, resumen: {}, resumenTotales, secciones, dias };

  const saldosCanal = canales7.map(cn => {
    const inicial = saldosIniciales[cn] || 0;
    const movimiento = canalMov[cn] || 0;
    return { canal: cn, inicial, movimiento, final: inicial + movimiento };
  });
  // Informativos: incluir también los que solo tienen saldo inicial (sin movimiento este mes).
  const mediosInfo = new Set<string>([...Object.keys(informativoMov), ...Object.keys(saldosInfoIniciales)]);
  const informativos: InformativoSaldo[] = Array.from(mediosInfo)
    .map(medio => {
      const inicial = saldosInfoIniciales[medio] || 0;
      const movimiento = informativoMov[medio] || 0;
      return { medio, inicial, movimiento, final: inicial + movimiento };
    })
    .filter(i => Math.abs(i.inicial) > 0.001 || Math.abs(i.movimiento) > 0.001)
    .sort((a, b) => a.medio.localeCompare(b.medio));

  const cuentas = Array.from(cuentasSet.values())
    .sort((a, b) => a.cod.localeCompare(b.cod));

  return {
    monthData,
    saldosCanal,
    informativos,
    sinClasificar,
    sinMapear: Array.from(sinMapearSet, ([cod, desc]) => ({ cod, desc })),
    cuentas,
    asientos: Object.keys(asientos).length,
  };
}
