/**
 * CHECK-LIST OPERATIVO
 *
 * Dos vistas en un mismo módulo:
 *  - "Mi Check-List": las tareas que le tocan HOY al usuario según su rol, para tildar.
 *  - "Armar Check-List": define las tareas recurrentes del rol que tiene a cargo.
 *      · El admin arma las de los líderes
 *      · El líder arma las de los encargados
 *
 * Las tareas son recurrentes por día de la semana (una tarea del "Lunes 10:00"
 * aparece todos los lunes) y las marcas se guardan por fecha.
 */
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { motion } from 'motion/react';
import { CheckSquare, Plus, Trash2, Clock, Calendar, ListChecks, Check, X, Users, Bell, ChevronRight, Search, Pencil, MessageSquare } from 'lucide-react';
import { cn } from '../lib/utils';
import { supabase } from '../lib/supabase';
import { Branch } from '../types';
import LiderBibliotecaView from './LiderBibliotecaView';
import LiderSemanaView from './LiderSemanaView';

const DIAS = [
  { id: 1, label: 'Lunes', short: 'LUN' },
  { id: 2, label: 'Martes', short: 'MAR' },
  { id: 3, label: 'Miércoles', short: 'MIÉ' },
  { id: 4, label: 'Jueves', short: 'JUE' },
  { id: 5, label: 'Viernes', short: 'VIE' },
  { id: 6, label: 'Sábado', short: 'SÁB' },
  { id: 0, label: 'Domingo', short: 'DOM' },
];

// Los roles se leen de roles_config: cada rol (Líder de Encargados, Líder de Cocina,
// Líder de Cocina y Depósito, Encargado, etc.) tiene su propio check-list.

interface ChecklistViewProps {
  branches: Branch[];
  selectedBranchId: string;
  currentUserRole?: string;
  currentUserName?: string;
  isReadOnly?: boolean;
  /** 'sucursal' = vista del encargado · 'lideres' = vista del líder */
  scope?: 'sucursal' | 'lideres';
}

interface Tarea {
  id: string;
  role: string;
  branch_id: string | null;
  task: string;
  weekday: number | null;         // día de la semana (solo diarias); null en periódicas
  tipo?: 'diaria' | 'semanal' | 'mensual';
  turno?: 'Mañana' | 'Tarde' | null; // solo diarias
  time: string | null;
  created_by?: string;
  notify_on_complete?: boolean;   // avisar por mail al líder cuando se completa este check-list
  categoria?: string;             // tipo de check-list: Apertura, Limpieza, Cierre, etc.
}

interface RolConfig {
  id: string;
  name: string;
  access_scope?: string;
}

interface Categoria {
  id: number;
  name: string;
  sort_order: number;
  active: boolean;
  notify_on_complete?: boolean; // avisar al líder al completar este tipo de check-list
}

interface Deadline {
  id: number;
  categoria: string;
  turno: string;    // 'Mañana' | 'Tarde' | '' (aplica a todos)
  deadline: string; // 'HH:MM'
}

export default function ChecklistView({
  branches,
  selectedBranchId,
  currentUserRole,
  currentUserName,
  isReadOnly,
  scope = 'sucursal'
}: ChecklistViewProps) {
  const roleKey = String(currentUserRole || '').toLowerCase();
  const esAdmin = roleKey === 'administrador';
  const esLider = esAdmin || roleKey.includes('lider') || roleKey.includes('líder');
  // Armar el check-list SOLO se habilita desde Gestión Líderes Operativos (scope 'lideres').
  const puedeArmar = scope === 'lideres' && esLider;
  // En Gestión Sucursal, un líder NO ve su propia agenda: monitorea el check-list de un rol
  // (encargado, cajero, jefe de cocina…) en una sucursal, para ver qué completaron y qué falta.
  const modoMonitoreo = scope === 'sucursal' && esLider;

  // Los líderes abren en "Mi Semana" (su tablero); los roles operativos en "Mi Check-List".
  const [activeTab, setActiveTab] = useState<'mias' | 'armar' | 'biblioteca' | 'semana' | 'creados'>(scope === 'lideres' ? 'semana' : 'mias');
  const [creadosAbierto, setCreadosAbierto] = useState<Set<string>>(new Set());
  const toggleCreado = (k: string) => setCreadosAbierto(prev => { const n = new Set(prev); n.has(k) ? n.delete(k) : n.add(k); return n; });
  // Clave (`${tipo}|${role}`) del check-list cuyo rol se está editando (muestra el selector).
  const [editandoRolGrupo, setEditandoRolGrupo] = useState<string | null>(null);
  const [monitorRol, setMonitorRol] = useState<string>('');
  const [monitorBranch, setMonitorBranch] = useState<string>('');
  const [tareas, setTareas] = useState<Tarea[]>([]);
  const [rolesDisponibles, setRolesDisponibles] = useState<RolConfig[]>([]);
  const [categorias, setCategorias] = useState<Categoria[]>([]);
  // Horas tope por check-list (categoría + turno). Pasada la hora: "vencido" y no se puede completar.
  const [deadlines, setDeadlines] = useState<Deadline[]>([]);
  // Exclusiones rol → sucursal (dónde NO opera un rol). No se avisa por esas combinaciones.
  const [roleExcludes, setRoleExcludes] = useState<{ id: number; role: string; branch_id: string }[]>([]);
  const [roleLinks, setRoleLinks] = useState<{ grupo: string; role: string }[]>([]);
  // Avisos de vencido ya disparados en esta sesión (evita reenvíos; el server igual deduplica).
  const vencidosAvisados = useRef<Set<string>>(new Set());
  // Rol para el que se están armando las tareas (lo elige quien administra)
  const [rolesDestino, setRolesDestino] = useState<string[]>([]); // se puede armar para varios roles a la vez
  const [marcas, setMarcas] = useState<Record<string, { id: string; done: boolean; by?: string; comentario?: string | null }>>({});
  // Comentario que se está editando en la vista diaria (task_id) y su borrador
  const [comentarioAbierto, setComentarioAbierto] = useState<string | null>(null);
  const [comentarioDraft, setComentarioDraft] = useState('');
  // Marcas de todo el período visible (semana + mes) para saber si una periódica ya se cumplió
  const [marcasMes, setMarcasMes] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);

  // Las tareas que ve/marca este usuario son las de SU propio rol
  const miRol = roleKey;

  // Fecha sobre la que se marca (por defecto hoy)
  const [fecha, setFecha] = useState(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  });

  const diaSemana = useMemo(() => {
    const [y, m, d] = fecha.split('-').map(Number);
    return new Date(y, m - 1, d).getDay();
  }, [fecha]);

  const ymd = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  // Semana (Lunes→Domingo) que contiene la fecha elegida → para periódicas semanales
  const rangoSemana = useMemo(() => {
    const [y, m, d] = fecha.split('-').map(Number);
    const base = new Date(y, m - 1, d);
    const dow = base.getDay(); // 0=Dom … 6=Sáb
    const haciaLunes = dow === 0 ? -6 : 1 - dow;
    const lunes = new Date(y, m - 1, d + haciaLunes);
    const domingo = new Date(lunes.getFullYear(), lunes.getMonth(), lunes.getDate() + 6);
    return { desde: ymd(lunes), hasta: ymd(domingo) };
  }, [fecha]);

  // Mes que contiene la fecha elegida → para periódicas mensuales
  const rangoMes = useMemo(() => {
    const [y, m] = fecha.split('-').map(Number);
    return { desde: ymd(new Date(y, m - 1, 1)), hasta: ymd(new Date(y, m, 0)) };
  }, [fecha]);

  // --- Formulario de alta ---
  const [nuevosDias, setNuevosDias] = useState<number[]>([1]); // varios días de la semana
  const toggleDia = (id: number) => setNuevosDias(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  const [nuevoTipo, setNuevoTipo] = useState<'diaria' | 'semanal' | 'mensual'>('diaria');
  const [nuevoTurno, setNuevoTurno] = useState<'Mañana' | 'Tarde'>('Mañana');
  const [nuevaHora, setNuevaHora] = useState('');
  const [nuevasSucursales, setNuevasSucursales] = useState<string[]>(['all']); // 'all' = todas, o varias sucursales
  const [nuevaCategoria, setNuevaCategoria] = useState('General'); // tipo de check-list (Apertura, Limpieza, Cierre…)
  // Banco de preguntas (repositorio): se eligen al armar, no se escriben a mano.
  const [biblioteca, setBiblioteca] = useState<{ id: number; categoria: string; task: string; orden: number }[]>([]);
  const [preguntasSel, setPreguntasSel] = useState<Set<number>>(new Set());
  const [busquedaPreg, setBusquedaPreg] = useState('');
  const togglePregunta = (id: number) => setPreguntasSel(prev => {
    const next = new Set(prev);
    next.has(id) ? next.delete(id) : next.add(id);
    return next;
  });
  const toggleSucursal = (id: string) => {
    if (id === 'all') { setNuevasSucursales(['all']); return; }
    setNuevasSucursales(prev => {
      const sinAll = prev.filter(x => x !== 'all');
      const next = sinAll.includes(id) ? sinAll.filter(x => x !== id) : [...sinAll, id];
      return next.length === 0 ? ['all'] : next;
    });
  };

  const cargarRoles = async () => {
    try {
      const { data } = await supabase.from('roles_config').select('id, name, access_scope').order('name');
      const roles = (data as RolConfig[]) || [];
      setRolesDisponibles(roles);
      // Preseleccionar un rol destino razonable según quién está mirando
      if (rolesDestino.length === 0 && roles.length > 0) {
        const buscado = scope === 'lideres'
          ? roles.find(r => String(r.id).toLowerCase().includes('lider') || String(r.name).toLowerCase().includes('líder'))
          : roles.find(r => String(r.id).toLowerCase().includes('encargado'));
        setRolesDestino([buscado?.id || roles[0].id]);
      }
    } catch { setRolesDisponibles([]); }
  };

  const cargarCategorias = async () => {
    try {
      const { data } = await supabase
        .from('checklist_categorias')
        .select('*')
        .eq('active', true)
        .order('sort_order');
      setCategorias((data as Categoria[]) || []);
    } catch { setCategorias([]); }
  };

  // ── Horas tope (deadlines) por check-list ──
  const cargarDeadlines = async () => {
    try {
      const { data } = await supabase.from('checklist_deadlines').select('*').limit(5000);
      setDeadlines((data as Deadline[]) || []);
    } catch { setDeadlines([]); }
  };

  // ── Exclusiones rol → sucursal ──
  const cargarRoleExcludes = async () => {
    try {
      const { data } = await supabase.from('checklist_role_branch_excludes').select('*').limit(5000);
      setRoleExcludes((data as { id: number; role: string; branch_id: string }[]) || []);
    } catch { setRoleExcludes([]); }
  };
  // ¿El rol NO opera en esa sucursal? (está excluido)
  const estaExcluido = (role: string, branchId: string) =>
    roleExcludes.some(e => e.role === role && e.branch_id === branchId);

  // ─── Roles que COMPARTEN check-list (si uno completa, cuenta para todos) ───
  const cargarRoleLinks = async () => {
    try {
      const { data } = await supabase.from('checklist_role_links').select('grupo, role').limit(5000);
      setRoleLinks((data as { grupo: string; role: string }[]) || []);
    } catch { setRoleLinks([]); }
  };
  const grupoDeRol = (role: string) => roleLinks.find(l => l.role === role)?.grupo || role;
  const estaEnGrupo = (role: string) => roleLinks.some(l => l.role === role);
  const toggleLink = async (role: string) => {
    if (isReadOnly) return;
    try {
      if (estaEnGrupo(role)) {
        await supabase.from('checklist_role_links').delete().eq('grupo', 'operativos').eq('role', role);
      } else {
        await supabase.from('checklist_role_links').insert({ grupo: 'operativos', role });
      }
      await cargarRoleLinks();
    } catch (e: any) { alert('Error al guardar el grupo: ' + (e?.message || e)); }
  };
  // Clave lógica de una tarea para compartir "hecho" entre roles del mismo grupo.
  const claveLogica = (t: Tarea) =>
    `${grupoDeRol(t.role)}|${(t.categoria || 'General').trim().toLowerCase()}|${t.turno || ''}|${(t.task || '').trim().toLowerCase()}`;
  // Conjunto de claves lógicas ya completadas en la sucursal/fecha actual (según `marcas`).
  const doneLogicos = useMemo(() => {
    const s = new Set<string>();
    const byId = new Map(tareas.map(t => [t.id, t]));
    Object.entries(marcas).forEach(([taskId, m]) => {
      if (!m?.done) return;
      const t = byId.get(taskId);
      if (t) s.add(claveLogica(t));
    });
    return s;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [marcas, tareas, roleLinks]);
  // ¿La tarea está hecha, por sí misma o por un rol del mismo grupo?
  const hechaCompartida = (t: Tarea) => !!marcas[t.id]?.done || doneLogicos.has(claveLogica(t));
  // Alterna la exclusión de un (rol, sucursal).
  const toggleExcluir = async (role: string, branchId: string) => {
    if (isReadOnly) return;
    try {
      const existente = roleExcludes.find(e => e.role === role && e.branch_id === branchId);
      if (existente) {
        await supabase.from('checklist_role_branch_excludes').delete().eq('id', existente.id);
      } else {
        await supabase.from('checklist_role_branch_excludes').insert({ role, branch_id: branchId });
      }
      await cargarRoleExcludes();
    } catch (e: any) { alert('Error al guardar la exclusión: ' + (e?.message || e)); }
  };

  // Hora tope para un (categoría, turno): match exacto por turno; si no hay, el de turno '' (todos).
  const horaTope = (categoria: string, turno: string): string | null => {
    const cat = (categoria || 'General').toLowerCase();
    const tu = turno || '';
    const exacto = deadlines.find(d => d.categoria.toLowerCase() === cat && (d.turno || '') === tu);
    if (exacto) return exacto.deadline;
    const general = deadlines.find(d => d.categoria.toLowerCase() === cat && (d.turno || '') === '');
    return general?.deadline || null;
  };

  // ¿El check-list (categoría, turno) está vencido para la fecha elegida? (bloqueo en la UI: exacto)
  const estaVencido = (categoria: string, turno: string): boolean => {
    const tope = horaTope(categoria, turno);
    if (!tope) return false;
    const limite = new Date(`${fecha}T${tope}:00`);
    if (isNaN(limite.getTime())) return false;
    return Date.now() > limite.getTime();
  };

  // Minutos de gracia antes de AVISAR por mail (el bloqueo en la UI es a la hora exacta).
  const GRACIA_AVISO_MIN = 20;
  // ¿Corresponde mandar el aviso de vencido? (pasados los 20 min de la hora tope)
  const vencidoParaAviso = (categoria: string, turno: string): boolean => {
    const tope = horaTope(categoria, turno);
    if (!tope) return false;
    const limite = new Date(`${fecha}T${tope}:00`);
    if (isNaN(limite.getTime())) return false;
    return Date.now() > limite.getTime() + GRACIA_AVISO_MIN * 60 * 1000;
  };

  // Guarda/actualiza/borra la hora tope de un (categoría, turno).
  const guardarDeadline = async (categoria: string, turno: string, value: string) => {
    const tu = turno || '';
    try {
      if (!value) {
        await supabase.from('checklist_deadlines').delete()
          .eq('categoria', categoria).eq('turno', tu);
      } else {
        await supabase.from('checklist_deadlines')
          .upsert({ categoria, turno: tu, deadline: value, updated_at: new Date().toISOString() },
                  { onConflict: 'categoria,turno' });
      }
      await cargarDeadlines();
    } catch (e: any) { alert('Error al guardar la hora tope: ' + (e?.message || e)); }
  };

  // Enciende/apaga el aviso al líder para TODO un tipo de check-list (categoría)
  const toggleCategoriaAvisa = async (cat: Categoria) => {
    const { error } = await supabase
      .from('checklist_categorias')
      .update({ notify_on_complete: !cat.notify_on_complete })
      .eq('id', cat.id);
    if (error) { alert('Error al guardar el aviso: ' + error.message); return; }
    await cargarCategorias();
  };

  // Carga el banco de preguntas (repositorio compartido, filtrado al asignar)
  const cargarBiblioteca = async () => {
    try {
      const { data } = await supabase.from('checklist_biblioteca').select('*').order('categoria').order('orden').limit(20000);
      setBiblioteca((data as { id: number; categoria: string; task: string; orden: number }[]) || []);
    } catch { setBiblioteca([]); }
  };

  const cargarTareas = async () => {
    setLoading(true);
    try {
      // Paginar: el servidor (PostgREST max-rows) corta la respuesta aunque el
      // cliente pida más, ocultando filas en silencio (p. ej. las de turno tarde).
      // Traemos de a 1000 por rango hasta que no venga nada más.
      const pageSize = 1000;
      let from = 0;
      let all: Tarea[] = [];
      // orden estable por id para que la paginación no repita ni saltee filas
      for (let guard = 0; guard < 200; guard++) {
        const { data, error } = await supabase
          .from('checklist_tasks')
          .select('*')
          .order('id')
          .range(from, from + pageSize - 1);
        if (error) break;
        const chunk = (data as Tarea[]) || [];
        all = all.concat(chunk);
        if (chunk.length === 0) break; // no hay más filas
        from += chunk.length;          // avanzar por lo realmente recibido
      }
      setTareas(all);
    } catch { setTareas([]); }
    setLoading(false);
  };

  // Sucursal efectiva para las marcas: en monitoreo es la sucursal elegida por el líder
  const branchMarcas = modoMonitoreo ? monitorBranch : selectedBranchId;

  const cargarMarcas = async () => {
    if (!branchMarcas) { setMarcas({}); return; }
    try {
      const { data } = await supabase
        .from('checklist_marks')
        .select('*')
        .eq('date', fecha)
        .eq('branch_id', branchMarcas);
      const map: Record<string, { id: string; done: boolean; by?: string; comentario?: string | null }> = {};
      (data || []).forEach((m: any) => { map[m.task_id] = { id: m.id, done: m.done, by: m.marked_by, comentario: m.comentario }; });
      setMarcas(map);
    } catch { setMarcas({}); }
  };

  // Carga las marcas de todo el período visible (unión de la semana y el mes de la fecha)
  const cargarMarcasMes = async () => {
    if (!branchMarcas) { setMarcasMes([]); return; }
    const desde = rangoSemana.desde < rangoMes.desde ? rangoSemana.desde : rangoMes.desde;
    const hasta = rangoSemana.hasta > rangoMes.hasta ? rangoSemana.hasta : rangoMes.hasta;
    try {
      const { data } = await supabase
        .from('checklist_marks')
        .select('*')
        .eq('branch_id', branchMarcas)
        .gte('date', desde)
        .lte('date', hasta);
      setMarcasMes(data || []);
    } catch { setMarcasMes([]); }
  };

  useEffect(() => { cargarTareas(); cargarRoles(); cargarCategorias(); cargarBiblioteca(); cargarDeadlines(); cargarRoleExcludes(); cargarRoleLinks(); }, []);
  // Al entrar a Armar/Creados, refrescar tipos/banco/tareas (pueden haberse creado en Biblioteca).
  useEffect(() => {
    if (activeTab === 'armar' || activeTab === 'creados') {
      cargarCategorias(); cargarBiblioteca(); cargarTareas(); cargarDeadlines(); cargarRoleExcludes(); cargarRoleLinks();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);
  useEffect(() => { cargarMarcas(); cargarMarcasMes(); }, [fecha, branchMarcas]);

  // Roles que tienen al menos una tarea creada (para que el líder elija a quién monitorear).
  // Se excluyen los roles de líder (su agenda se ve/arma desde Gestión Líderes).
  const rolesConTareas = useMemo(() => {
    const idsConTareas = new Set(tareas.map(t => t.role));
    return rolesDisponibles.filter(r =>
      idsConTareas.has(r.id) && !/lider|líder/i.test(`${r.id} ${r.name}`));
  }, [tareas, rolesDisponibles]);

  // Defaults del monitoreo: primera sucursal real y primer rol con tareas
  useEffect(() => {
    if (!modoMonitoreo) return;
    if (!monitorBranch) {
      const real = branches.find(b => b.id !== 'all');
      if (real) setMonitorBranch(real.id);
    }
    if (!monitorRol && rolesConTareas.length > 0) setMonitorRol(rolesConTareas[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modoMonitoreo, branches, rolesConTareas]);

  // Tareas propias (rol del usuario) — vista del encargado que ejecuta.
  // Trae TODO el día (mañana + tarde); el turno se muestra adentro de cada tipo de check-list.
  const misTareasHoy = useMemo(() => {
    return tareas.filter(t =>
      t.role === miRol &&
      t.weekday === diaSemana &&
      (!t.branch_id || t.branch_id === 'all' || t.branch_id === selectedBranchId)
    ).sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')));
  }, [tareas, miRol, diaSemana, selectedBranchId]);

  // Periódicas (semanales/mensuales) del rol del subordinado — no dependen del día ni del turno
  const misPeriodicas = useMemo(() => {
    if (modoMonitoreo) return [];
    return tareas.filter(t =>
      t.role === miRol &&
      (t.tipo === 'semanal' || t.tipo === 'mensual') &&
      (!t.branch_id || t.branch_id === 'all' || t.branch_id === selectedBranchId)
    ).sort((a, b) => String(a.task).localeCompare(String(b.task)));
  }, [tareas, miRol, selectedBranchId, modoMonitoreo]);
  const misSemanales = useMemo(() => misPeriodicas.filter(t => t.tipo === 'semanal'), [misPeriodicas]);
  const misMensuales = useMemo(() => misPeriodicas.filter(t => t.tipo === 'mensual'), [misPeriodicas]);

  // ¿Una periódica ya se cumplió dentro de su período? Devuelve la marca (o null)
  const periodicaHecha = (t: Tarea) => {
    const rango = t.tipo === 'mensual' ? rangoMes : rangoSemana;
    return marcasMes.find((m: any) => m.task_id === t.id && m.done && m.date >= rango.desde && m.date <= rango.hasta) || null;
  };

  const togglePeriodica = async (t: Tarea) => {
    if (isReadOnly) return;
    if (!selectedBranchId) { alert('No hay sucursal seleccionada.'); return; }
    const marcaBranch = selectedBranchId === 'all' ? 'all' : selectedBranchId;
    const hecha = periodicaHecha(t);
    if (hecha) {
      // Destildar: se apaga la marca cumplida del período
      const { error } = await supabase.from('checklist_marks').update({ done: false }).eq('id', hecha.id);
      if (error) { alert('Error al guardar: ' + error.message); return; }
    } else {
      const id = `${t.id}-${marcaBranch}-${fecha}`;
      const { error } = await supabase.from('checklist_marks').upsert({
        id,
        task_id: t.id,
        branch_id: marcaBranch,
        date: fecha,
        done: true,
        marked_by: currentUserName || '—',
        marked_at: new Date().toISOString()
      }, { onConflict: 'task_id,branch_id,date' });
      if (error) { alert('Error al guardar: ' + error.message); return; }
    }
    await cargarMarcasMes();
    await cargarMarcas();
  };

  // Tareas del rol y sucursal que el líder está monitoreando (todo el día: mañana + tarde)
  const tareasMonitor = useMemo(() => {
    if (!modoMonitoreo || !monitorRol) return [];
    return tareas.filter(t =>
      t.role === monitorRol &&
      t.weekday === diaSemana &&
      (!t.branch_id || t.branch_id === 'all' || t.branch_id === monitorBranch)
    ).sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')));
  }, [tareas, monitorRol, monitorBranch, diaSemana, modoMonitoreo]);

  // Periódicas (semanales/mensuales) del rol monitoreado
  const periodicasMonitor = useMemo(() => {
    if (!modoMonitoreo || !monitorRol) return [];
    return tareas.filter(t =>
      t.role === monitorRol &&
      (t.tipo === 'semanal' || t.tipo === 'mensual') &&
      (!t.branch_id || t.branch_id === 'all' || t.branch_id === monitorBranch)
    ).sort((a, b) => String(a.task).localeCompare(String(b.task)));
  }, [tareas, monitorRol, monitorBranch, modoMonitoreo]);

  // Vista efectiva: monitoreo (líder) o mis tareas (rol operativo)
  const tareasVista = modoMonitoreo ? tareasMonitor : misTareasHoy;
  // Periódicas a mostrar según el modo
  const periodicasVista = modoMonitoreo ? periodicasMonitor : misPeriodicas;
  const semanalesVista = useMemo(() => periodicasVista.filter(t => t.tipo === 'semanal'), [periodicasVista]);
  const mensualesVista = useMemo(() => periodicasVista.filter(t => t.tipo === 'mensual'), [periodicasVista]);

  // Orden de una categoría según checklist_categorias (las no listadas van al final, alfabético)
  const ordenCategoria = (name: string) =>
    categorias.find(c => c.name === name)?.sort_order ?? 9999;

  // Agrupa una lista de tareas por categoría (tipo de check-list), respetando el orden configurado
  const agruparPorCategoria = (lista: Tarea[]): Array<[string, Tarea[]]> => {
    const grupos: Record<string, Tarea[]> = {};
    lista.forEach(t => {
      const cat = t.categoria || 'General';
      (grupos[cat] ||= []).push(t);
    });
    return Object.entries(grupos).sort(
      (a, b) => ordenCategoria(a[0]) - ordenCategoria(b[0]) || a[0].localeCompare(b[0])
    );
  };

  // Diarias del día agrupadas por categoría (tipo de check-list)
  const tareasVistaPorCat = useMemo(() => agruparPorCategoria(tareasVista), [tareasVista, categorias]);

  // Detecta check-lists VENCIDOS (pasó la hora tope sin completarse) y avisa al líder por mail.
  // Se dispara cuando alguien abre la vista después de la hora tope; el server deduplica.
  useEffect(() => {
    const branchId = branchMarcas;
    if (!branchId || branchId === 'all') return; // hace falta una sucursal concreta
    const roleId = modoMonitoreo ? monitorRol : miRol;
    const roleLabel = modoMonitoreo ? nombreRol(monitorRol) : (currentUserRole || miRol);
    if (!roleId) return;
    if (estaExcluido(roleId, branchId)) return; // el rol no opera en esta sucursal
    // Agrupar lo visible por (categoría, turno)
    const grupos = new Map<string, { categoria: string; turno: string; tasks: Tarea[] }>();
    tareasVista.forEach(t => {
      const categoria = t.categoria || 'General';
      const turno = t.turno || '';
      const k = `${categoria}||${turno}`;
      if (!grupos.has(k)) grupos.set(k, { categoria, turno, tasks: [] });
      grupos.get(k)!.tasks.push(t);
    });
    grupos.forEach(({ categoria, turno, tasks }) => {
      const catCfg = categorias.find(c => c.name.toLowerCase() === categoria.toLowerCase());
      if (!catCfg?.notify_on_complete) return;         // solo si este check-list "avisa"
      if (!vencidoParaAviso(categoria, turno)) return;  // aún no pasaron los 20 min de gracia
      const pendientes = tasks.filter(t => !hechaCompartida(t));
      if (pendientes.length === 0) return;              // se completó a tiempo (por este rol o uno del grupo)
      const key = `${branchId}|${roleId}|${categoria}|${turno}|${fecha}`;
      if (vencidosAvisados.current.has(key)) return;
      vencidosAvisados.current.add(key);
      notificarChecklistVencido(categoria, pendientes, turno, roleId, roleLabel, branchId);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tareasVista, marcas, deadlines, categorias, fecha, branchMarcas, modoMonitoreo, monitorRol, miRol, roleExcludes, roleLinks, tareas]);

  // Dentro de un tipo, separar las tareas por turno (Mañana / Tarde / Sin turno)
  const porTurno = (lista: Tarea[]): Array<[string, Tarea[]]> => ([
    ['Mañana', lista.filter(t => t.turno === 'Mañana')],
    ['Tarde', lista.filter(t => t.turno === 'Tarde')],
    ['Sin turno', lista.filter(t => !t.turno)],
  ] as Array<[string, Tarea[]]>).filter(([, l]) => l.length > 0);

  // Acordeón: qué tipos de check-list están abiertos. Si hay uno solo, abre por defecto.
  const [tiposAbiertos, setTiposAbiertos] = useState<Record<string, boolean>>({});
  const tipoAbierto = (cat: string) => tiposAbiertos[cat] ?? (tareasVistaPorCat.length === 1);
  const toggleTipo = (cat: string) => setTiposAbiertos(p => ({ ...p, [cat]: !tipoAbierto(cat) }));

  // Tareas del rol que se está administrando (el elegido en el selector)
  // Tareas de los roles seleccionados (para el contador del encabezado)
  const tareasQueArmo = useMemo(() =>
    tareas.filter(t => rolesDestino.includes(t.role)),
    [tareas, rolesDestino]);

  const tareasDeRol = (roleId: string) => tareas.filter(t => t.role === roleId)
    .sort((a, b) => (a.weekday ?? 99) - (b.weekday ?? 99) || String(a.time || '').localeCompare(String(b.time || '')));

  const nombreRol = (roleId: string) => rolesDisponibles.find(r => r.id === roleId)?.name || roleId;

  // Check-Lists ya creados (armados), agrupados por TIPO y por ROL.
  // Se consolidan las preguntas distintas (sin repetir por día/sucursal), con sus turnos.
  const creados = useMemo(() => {
    const byTipo = new Map<string, Map<string, Map<string, Set<string>>>>(); // tipo -> rol -> pregunta -> turnos
    const turnosPorTipo = new Map<string, Set<string>>(); // tipo -> turnos presentes
    tareas.forEach(t => {
      const tipo = t.categoria || 'General';
      const role = t.role || '—';
      const task = (t.task || '').trim();
      if (!task) return;
      if (!byTipo.has(tipo)) byTipo.set(tipo, new Map());
      const roles = byTipo.get(tipo)!;
      if (!roles.has(role)) roles.set(role, new Map());
      const preguntas = roles.get(role)!;
      if (!preguntas.has(task)) preguntas.set(task, new Set());
      if (t.turno) preguntas.get(task)!.add(t.turno);
      if (!turnosPorTipo.has(tipo)) turnosPorTipo.set(tipo, new Set());
      turnosPorTipo.get(tipo)!.add(t.turno || '');
    });
    // Orden y nombre "lindo" del tipo, tolerante a mayúsculas (las tareas pueden
    // tener la categoría en minúscula aunque en la tabla esté capitalizada).
    const catByLower = new Map(categorias.map(c => [c.name.toLowerCase(), c]));
    const orderCat = (name: string) => catByLower.get(name.toLowerCase())?.sort_order ?? 999;
    const nombreTipo = (name: string) => catByLower.get(name.toLowerCase())?.name
      || (name ? name.charAt(0).toUpperCase() + name.slice(1) : name);
    return Array.from(byTipo.keys())
      .sort((a, b) => orderCat(a) - orderCat(b) || a.localeCompare(b))
      .map(tipo => {
        const rolesMap = byTipo.get(tipo)!;
        const roles = Array.from(rolesMap.keys())
          .sort((a, b) => nombreRol(a).localeCompare(nombreRol(b)))
          .map(role => ({
            role,
            preguntas: Array.from(rolesMap.get(role)!.entries())
              .map(([task, turnos]) => ({ task, turnos: Array.from(turnos).sort() }))
              .sort((a, b) => a.task.localeCompare(b.task)),
          }));
        const totalPreg = roles.reduce((m, r) => m + r.preguntas.length, 0);
        const turnos = Array.from(turnosPorTipo.get(tipo) || []).sort(); // '' primero, luego Mañana/Tarde
        return { tipo, label: nombreTipo(tipo), roles, totalPreg, turnos };
      });
  }, [tareas, categorias, rolesDisponibles]);

  // Borra TODO un check-list (tipo) para un rol: todas las filas (días/turnos/sucursales).
  const borrarGrupo = async (tipo: string, role: string) => {
    if (!window.confirm(`¿Eliminar TODO el check-list de "${tipo}" para ${nombreRol(role)}?\nSe borran todas las preguntas de ese tipo para ese rol.`)) return;
    const { error } = await supabase.from('checklist_tasks').delete().eq('role', role).eq('categoria', tipo);
    if (error) { alert('Error al eliminar: ' + error.message); return; }
    await cargarTareas();
  };

  // Cambia el ROL de un check-list ya creado: reasigna TODAS sus filas (días/turnos/
  // sucursales) del rol actual al rol destino. Las marcas ya hechas se conservan (van por
  // task_id). Si el rol destino ya tiene ese mismo tipo, las preguntas se fusionan.
  const cambiarRolGrupo = async (tipo: string, role: string, destinoId: string) => {
    if (!destinoId || destinoId === role) { setEditandoRolGrupo(null); return; }
    if (!window.confirm(`¿Mover todas las preguntas de "${tipo}" de ${nombreRol(role)} a ${nombreRol(destinoId)}?`)) {
      setEditandoRolGrupo(null); return;
    }
    const { error } = await supabase.from('checklist_tasks').update({ role: destinoId }).eq('role', role).eq('categoria', tipo);
    setEditandoRolGrupo(null);
    if (error) { alert('Error al cambiar el rol: ' + error.message); return; }
    await cargarTareas();
  };

  // Borra una tarea puntual del check-list creado (todas sus filas: días/turnos/sucursales).
  const borrarTareaCreado = async (tipo: string, role: string, task: string) => {
    if (!window.confirm(`¿Eliminar esta tarea del check-list de ${nombreRol(role)}?\n\n"${task}"`)) return;
    const { error } = await supabase.from('checklist_tasks').delete().eq('role', role).eq('categoria', tipo).eq('task', task);
    if (error) { alert('Error al eliminar: ' + error.message); return; }
    await cargarTareas();
  };

  // Renombra un tipo de check-list en todas las tablas que lo referencian.
  const renombrarTipo = async (tipo: string, label: string) => {
    const nuevo = window.prompt(`Nuevo nombre para el check-list "${label}":`, label)?.trim();
    if (!nuevo || nuevo.toLowerCase() === label.toLowerCase()) return;
    try {
      await supabase.from('checklist_categorias').update({ name: nuevo }).ilike('name', tipo);
      await supabase.from('checklist_tasks').update({ categoria: nuevo }).ilike('categoria', tipo);
      await supabase.from('checklist_biblioteca').update({ categoria: nuevo }).ilike('categoria', tipo);
      await supabase.from('checklist_deadlines').update({ categoria: nuevo }).ilike('categoria', tipo);
      await Promise.all([cargarTareas(), cargarCategorias(), cargarBiblioteca(), cargarDeadlines()]);
    } catch (e: any) {
      alert('Error al renombrar: ' + (e.message || e));
    }
  };
  const rolesDestinoLabel = useMemo(() =>
    rolesDestino.map(nombreRol).join(', ') || '—',
    [rolesDisponibles, rolesDestino]);

  // Fila de una tarea en el listado de armado (reutilizable para diarias y periódicas)
  const filaTareaArmado = (t: Tarea) => {
    const esTodas = !t.branch_id || t.branch_id === 'all';
    const suc = esTodas ? 'Todas las sucursales' : (branches.find(b => b.id === t.branch_id)?.name || t.branch_id);
    return (
      <div key={t.id} className="flex items-center gap-2 bg-bg-card border border-border-dim rounded px-3 py-2">
        <span className="flex-1 text-[11px] font-bold uppercase text-text-main">{t.task}</span>
        {t.categoria && t.categoria !== 'General' && (
          <span className="text-[8px] font-black uppercase px-2 py-0.5 rounded shrink-0 text-violet-600 bg-violet-500/10 border border-violet-500/30">{t.categoria}</span>
        )}
        {t.turno && (
          <span className="text-[8px] font-black uppercase px-2 py-0.5 rounded shrink-0 text-amber-600 bg-amber-500/10 border border-amber-500/30">{t.turno}</span>
        )}
        <span className={cn(
          "text-[8px] font-black uppercase px-2 py-0.5 rounded shrink-0 flex items-center gap-1",
          esTodas ? "text-text-dim bg-bg-accent border border-border-dim" : "text-brand-500 bg-brand-500/10"
        )}>
          <Users size={9} /> {suc}
        </span>
        {t.time && (
          <span className="text-[9px] font-mono font-black text-text-dim shrink-0">{t.time}</span>
        )}
        {!isReadOnly && (
          <button onClick={() => borrarTarea(t.id)} className="text-text-dim hover:text-red-500 shrink-0">
            <Trash2 size={13} />
          </button>
        )}
      </div>
    );
  };

  // Fila de una tarea diaria en la vista de marcado (reutilizable para cada grupo/categoría)
  const filaDiaria = (t: Tarea) => {
    const marca = marcas[t.id];
    const hecha = hechaCompartida(t); // hecho por este rol o por otro rol del mismo grupo
    const tope = horaTope(t.categoria || 'General', t.turno || '');
    const vencido = !hecha && estaVencido(t.categoria || 'General', t.turno || '');
    const editando = comentarioAbierto === t.id;
    const puedeComentar = !isReadOnly && !modoMonitoreo;
    return (
      <div key={t.id}
        className={cn(
          "rounded-lg border transition-all",
          hecha
            ? "bg-emerald-500/5 border-emerald-500/30"
            : vencido
              ? "bg-red-500/10 border-red-500/40"
              : modoMonitoreo
                ? "bg-red-500/5 border-red-500/30"
                : "bg-bg-card border-border-dim hover:border-brand-500/40"
        )}>
        <div
          onClick={() => { if (!modoMonitoreo) toggleMarca(t.id); }}
          className={cn(
            "flex items-center gap-3 p-3.5",
            modoMonitoreo || vencido ? "cursor-default" : "cursor-pointer"
          )}>
          <div className={cn(
            "w-5 h-5 rounded border-2 flex items-center justify-center shrink-0 transition-all",
            hecha ? "bg-emerald-500 border-emerald-500" : vencido ? "border-red-500/60" : modoMonitoreo ? "border-red-500/50" : "border-border-dim"
          )}>
            {hecha && <Check size={13} className="text-white" strokeWidth={3} />}
            {vencido && <X size={13} className="text-red-500" strokeWidth={3} />}
          </div>
          <div className="flex-1 min-w-0">
            <p className={cn("text-[11px] font-bold uppercase",
              hecha ? "text-text-dim line-through" : vencido ? "text-red-500" : "text-text-main")}>{t.task}</p>
            {marca?.by && hecha ? (
              <p className="text-[8px] font-bold uppercase text-emerald-600 mt-0.5">Marcada por {marca.by}</p>
            ) : vencido ? (
              <p className="text-[8px] font-black uppercase text-red-500 mt-0.5">Vencido · debía completarse hasta las {tope} hs</p>
            ) : modoMonitoreo && !hecha ? (
              <p className="text-[8px] font-black uppercase text-red-500 mt-0.5">Pendiente</p>
            ) : null}
          </div>
          {vencido && (
            <span className="text-[8px] font-black uppercase px-2 py-0.5 rounded shrink-0 text-red-600 bg-red-500/15 border border-red-500/40">Vencido</span>
          )}
          {(() => {
            const esTodas = !t.branch_id || t.branch_id === 'all';
            const suc = esTodas ? 'Todas' : (branches.find(b => b.id === t.branch_id)?.name || t.branch_id);
            return (
              <span className={cn(
                "text-[8px] font-black uppercase px-2 py-0.5 rounded shrink-0 flex items-center gap-1",
                esTodas ? "text-text-dim bg-bg-accent border border-border-dim" : "text-brand-500 bg-brand-500/10"
              )}>
                <Users size={9} /> {suc}
              </span>
            );
          })()}
          {t.time && (
            <span className="text-[9px] font-mono font-black text-text-dim flex items-center gap-1 shrink-0">
              <Clock size={11} /> {t.time}
            </span>
          )}
          {puedeComentar && (
            <button
              type="button"
              title={marca?.comentario ? 'Editar aclaración' : 'Agregar aclaración'}
              onClick={(e) => {
                e.stopPropagation();
                if (editando) { setComentarioAbierto(null); setComentarioDraft(''); }
                else { setComentarioAbierto(t.id); setComentarioDraft(marca?.comentario || ''); }
              }}
              className={cn(
                "shrink-0 p-1.5 rounded-md border transition-colors",
                marca?.comentario
                  ? "text-brand-500 bg-brand-500/10 border-brand-500/30"
                  : "text-text-dim border-border-dim hover:text-brand-500 hover:border-brand-500/40"
              )}>
              <MessageSquare size={13} />
            </button>
          )}
        </div>
        {marca?.comentario && !editando && (
          <div className="px-3.5 pb-3 -mt-1">
            <p className="text-[10px] text-text-dim bg-bg-accent/50 rounded-md px-2.5 py-1.5 flex items-start gap-1.5 border border-border-dim">
              <MessageSquare size={11} className="mt-0.5 shrink-0 text-brand-500" />
              <span className="whitespace-pre-wrap break-words normal-case">{marca.comentario}</span>
            </p>
          </div>
        )}
        {editando && (
          <div className="px-3.5 pb-3 -mt-1" onClick={(e) => e.stopPropagation()}>
            <textarea
              value={comentarioDraft}
              onChange={(e) => setComentarioDraft(e.target.value)}
              placeholder="Escribí una aclaración para esta tarea…"
              rows={2}
              autoFocus
              className="w-full text-[11px] rounded-md border border-border-dim bg-bg-card px-2.5 py-1.5 text-text-main focus:border-brand-500/60 outline-none resize-y"
            />
            <div className="flex items-center gap-2 mt-1.5">
              <button type="button" onClick={() => guardarComentario(t.id, comentarioDraft)}
                className="text-[9px] font-black uppercase px-3 py-1 rounded-md bg-brand-500 text-white hover:bg-brand-600">Guardar</button>
              <button type="button" onClick={() => { setComentarioAbierto(null); setComentarioDraft(''); }}
                className="text-[9px] font-black uppercase px-3 py-1 rounded-md border border-border-dim text-text-dim hover:text-text-main">Cancelar</button>
              {marca?.comentario && (
                <button type="button" onClick={() => guardarComentario(t.id, '')}
                  className="text-[9px] font-black uppercase px-3 py-1 rounded-md border border-red-500/40 text-red-500 hover:bg-red-500/10 ml-auto">Borrar</button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  // Envío genérico a la Edge Function de avisos (fire-and-forget, dedup server-side).
  const enviarAviso = async (payload: Record<string, unknown>) => {
    try {
      // La app no usa Supabase Auth (login propio por roles), así que si no hay sesión
      // usamos el anon key como bearer: es un JWT válido y pasa el Verify JWT del gateway.
      const anon = import.meta.env.VITE_SUPABASE_ANON_KEY;
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token || anon;
      await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/notify-checklist`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
          'apikey': anon,
        },
        body: JSON.stringify(payload),
      });
    } catch (e) { console.warn('No se pudo enviar el aviso de check-list:', e); }
  };

  // Avisa al líder por mail cuando el operativo COMPLETA un check-list (una categoría) del turno.
  const notificarChecklistCompleto = async (categoria: string, tasks: Tarea[], turno: string) => {
    const hora = new Date().toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false });
    await enviarAviso({
      kind: 'completed',
      role: miRol,
      role_label: currentUserRole || miRol,
      turno, categoria, fecha,
      branch_id: selectedBranchId,
      branch_name: branches.find(b => b.id === selectedBranchId)?.name || selectedBranchId,
      by: currentUserName || '',
      completed_at: hora,
      tasks: tasks.map(t => ({ task: t.task, nota: marcas[t.id]?.comentario || '' })),
    });
  };

  // Avisa al líder por mail cuando un check-list queda VENCIDO (pasó la hora tope sin completarse).
  const notificarChecklistVencido = async (categoria: string, pendientes: Tarea[], turno: string,
    roleId: string, roleLabel: string, branchId: string) => {
    await enviarAviso({
      kind: 'overdue',
      role: roleId,
      role_label: roleLabel || roleId,
      turno, categoria, fecha,
      branch_id: branchId,
      branch_name: branches.find(b => b.id === branchId)?.name || branchId,
      deadline: horaTope(categoria, turno) || '',
      tasks: pendientes.map(t => ({ task: t.task, nota: marcas[t.id]?.comentario || '' })),
    });
  };

  const toggleMarca = async (taskId: string) => {
    if (isReadOnly) return;
    if (!selectedBranchId) { alert('No hay sucursal seleccionada.'); return; }
    // Si el usuario ve "todas las sucursales" (líder), las marcas se guardan bajo 'all'.
    const marcaBranch = selectedBranchId === 'all' ? 'all' : selectedBranchId;
    const actual = marcas[taskId];
    const nuevoEstado = !actual?.done;
    // Bloqueo por hora tope: si el check-list está vencido, no se puede COMPLETAR
    // (sí se puede destildar para corregir).
    if (nuevoEstado) {
      const tt = (modoMonitoreo ? tareasMonitor : misTareasHoy).find(t => t.id === taskId)
        || tareas.find(t => t.id === taskId);
      const cat = tt?.categoria || 'General';
      const tu = tt?.turno || '';
      if (estaVencido(cat, tu)) {
        alert(`Vencido: este check-list debía completarse hasta las ${horaTope(cat, tu)} hs. Ya no se puede marcar.`);
        return;
      }
    }
    const id = `${taskId}-${marcaBranch}-${fecha}`;
    const { error } = await supabase.from('checklist_marks').upsert({
      id,
      task_id: taskId,
      branch_id: marcaBranch,
      date: fecha,
      done: nuevoEstado,
      marked_by: currentUserName || '—',
      marked_at: new Date().toISOString()
    }, { onConflict: 'task_id,branch_id,date' });
    if (error) { alert('Error al guardar: ' + error.message); return; }
    // ¿Con esta tilde se completó TODO el check-list (tipo + turno)?
    // El aviso es POR check-list y por turno: cada tipo (Apertura, Cierre…) tiene su perilla,
    // y mañana/tarde del mismo tipo avisan por separado.
    // Solo en la vista del propio rol (no cuando un líder monitorea) y en una sucursal concreta.
    if (nuevoEstado && !modoMonitoreo && selectedBranchId !== 'all') {
      const tarea = misTareasHoy.find(t => t.id === taskId);
      const cat = tarea?.categoria || 'General';
      const tu = tarea?.turno || '';
      const catCfg = categorias.find(c => c.name === cat);
      if (catCfg?.notify_on_complete) {
        const grupo = misTareasHoy.filter(t => (t.categoria || 'General') === cat && (t.turno || '') === tu);
        const completo = grupo.every(t => t.id === taskId ? true : !!marcas[t.id]?.done);
        if (completo) notificarChecklistCompleto(cat, grupo, tu);
      }
    }
    await cargarMarcas();
  };

  // Guarda (o borra) un comentario/aclaración en una tarea del día.
  // El comentario vive en la misma fila de checklist_marks (task + sucursal + fecha),
  // sin cambiar el estado de completado.
  const guardarComentario = async (taskId: string, texto: string) => {
    if (isReadOnly || modoMonitoreo) return;
    if (!selectedBranchId) { alert('No hay sucursal seleccionada.'); return; }
    const marcaBranch = selectedBranchId === 'all' ? 'all' : selectedBranchId;
    const actual = marcas[taskId];
    const id = `${taskId}-${marcaBranch}-${fecha}`;
    const { error } = await supabase.from('checklist_marks').upsert({
      id,
      task_id: taskId,
      branch_id: marcaBranch,
      date: fecha,
      done: actual?.done ?? false,
      comentario: texto.trim() || null,
      marked_by: actual?.by ?? (currentUserName || '—'),
      marked_at: new Date().toISOString(),
    }, { onConflict: 'task_id,branch_id,date' });
    if (error) { alert('Error al guardar el comentario: ' + error.message); return; }
    setComentarioAbierto(null);
    setComentarioDraft('');
    await cargarMarcas();
  };

  const agregarTarea = async () => {
    if (!puedeArmar) return;
    if (rolesDestino.length === 0) { alert('Elegí al menos un rol para el que armás el check-list.'); return; }
    // Preguntas elegidas del banco (sólo las del tipo de check-list seleccionado)
    const elegidas = biblioteca.filter(p => preguntasSel.has(p.id) && (p.categoria || '').trim().toLowerCase() === (nuevaCategoria || '').trim().toLowerCase());
    if (elegidas.length === 0) { alert('Elegí al menos una pregunta del banco. Para cargar preguntas nuevas, usá la pestaña Biblioteca.'); return; }
    if (nuevoTipo === 'diaria' && nuevosDias.length === 0) { alert('Elegí al menos un día de la semana.'); return; }
    // Sucursales destino: 'all' (o vacío) = una sola fila para todas; si no, una por cada sucursal
    const sucursalesDestino: (string | null)[] = (nuevasSucursales.includes('all') || nuevasSucursales.length === 0)
      ? [null]
      : nuevasSucursales;
    const filas: any[] = [];
    let seq = 0;
    let omitidas = 0;
    // Cada pregunta elegida se asigna a cada rol × cada sucursal seleccionados
    elegidas.forEach(preg => {
      const taskText = preg.task.trim();
      rolesDestino.forEach(roleId => {
        sucursalesDestino.forEach(branchId => {
          const base = {
            role: roleId,
            branch_id: branchId,
            task: taskText,
            tipo: nuevoTipo,
            time: nuevaHora || null,
            categoria: nuevaCategoria || 'General',
            created_by: currentUserName || '—',
            created_at: new Date().toISOString(),
          };
          // Evitar duplicados: misma pregunta ya asignada a ese rol/categoría/sucursal/tipo
          const yaExiste = (wd: number | null, tu: string | null) => tareas.some(t =>
            t.role === roleId &&
            (t.branch_id ?? null) === branchId &&
            (t.categoria || 'General') === (nuevaCategoria || 'General') &&
            t.task.trim().toLowerCase() === taskText.toLowerCase() &&
            (t.tipo || (t.weekday != null ? 'diaria' : 'semanal')) === nuevoTipo &&
            (nuevoTipo !== 'diaria' || ((t.weekday ?? null) === wd && (t.turno ?? null) === tu)));
          if (nuevoTipo === 'diaria') {
            nuevosDias.forEach(wd => {
              if (yaExiste(wd, nuevoTurno)) { omitidas++; return; }
              filas.push({ id: `${Date.now()}${seq++}${Math.random().toString(36).slice(2, 6)}`, ...base, weekday: wd, turno: nuevoTurno });
            });
          } else {
            if (yaExiste(null, null)) { omitidas++; return; }
            filas.push({ id: `${Date.now()}${seq++}${Math.random().toString(36).slice(2, 6)}`, ...base, weekday: null, turno: null });
          }
        });
      });
    });
    if (filas.length === 0) {
      alert('Esas preguntas ya estaban asignadas con esa configuración. No se agregó nada.');
      return;
    }
    const { error } = await supabase.from('checklist_tasks').insert(filas);
    if (error) { alert('Error al guardar: ' + error.message); return; }
    setPreguntasSel(new Set()); setBusquedaPreg(''); setNuevaHora('');
    await cargarTareas();
    if (omitidas > 0) alert(`Listo. Se asignaron ${filas.length} tarea(s). Se omitieron ${omitidas} que ya existían.`);
  };

  const borrarTarea = async (id: string) => {
    if (!window.confirm('¿Eliminar esta tarea del check-list?')) return;
    await supabase.from('checklist_tasks').delete().eq('id', id);
    await cargarTareas();
  };

  const cumplidas = tareasVista.filter(t => hechaCompartida(t)).length;
  const totalHoy = tareasVista.length;
  const pct = totalHoy > 0 ? Math.round((cumplidas / totalHoy) * 100) : 0;

  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="space-y-5">
      {/* Encabezado */}
      <div className="bg-bg-card border border-border-dim rounded-lg p-5">
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div className="flex items-center gap-3">
            <div className="bg-brand-500/10 p-2.5 rounded-lg"><CheckSquare className="text-brand-500" size={20} /></div>
            <div>
              <h2 className="text-base font-black uppercase text-text-main tracking-wider">
                {scope === 'sucursal' ? 'Check-List Sucursal' : 'Check-List Operativo'}
              </h2>
              <p className="text-[9px] text-text-dim uppercase font-bold">
                {scope === 'lideres'
                  ? 'Tareas de líderes operativos'
                  : modoMonitoreo ? 'Seguimiento del check-list por rol y sucursal' : 'Tareas de la sucursal'}
              </p>
            </div>
          </div>
          {puedeArmar && (
            <div className="flex gap-1 bg-bg-accent p-1 rounded-lg">
              <button onClick={() => setActiveTab('semana')}
                className={cn("px-4 py-2 rounded text-[9px] font-black uppercase tracking-widest transition-all",
                  activeTab === 'semana' ? "bg-brand-500 text-white" : "text-text-dim hover:text-text-main")}>
                Mi Semana
              </button>
              <button onClick={() => setActiveTab('biblioteca')}
                className={cn("px-4 py-2 rounded text-[9px] font-black uppercase tracking-widest transition-all",
                  activeTab === 'biblioteca' ? "bg-brand-500 text-white" : "text-text-dim hover:text-text-main")}>
                Biblioteca
              </button>
              <button onClick={() => setActiveTab('creados')}
                className={cn("px-4 py-2 rounded text-[9px] font-black uppercase tracking-widest transition-all",
                  activeTab === 'creados' ? "bg-brand-500 text-white" : "text-text-dim hover:text-text-main")}>
                Creados
              </button>
              <button onClick={() => setActiveTab('armar')}
                className={cn("px-4 py-2 rounded text-[9px] font-black uppercase tracking-widest transition-all",
                  activeTab === 'armar' ? "bg-brand-500 text-white" : "text-text-dim hover:text-text-main")}>
                Armar Check-Lists
              </button>
            </div>
          )}
        </div>
      </div>

      {/* ─── MI CHECK-LIST ─── */}
      {activeTab === 'mias' && (
        <div className="bg-bg-sidebar border border-border-dim rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-3">
            <div className="flex items-center gap-2">
              <Calendar size={14} className="text-brand-500" />
              <input type="date" value={fecha} onChange={e => setFecha(e.target.value)}
                className="bg-bg-accent border border-border-dim rounded px-3 py-1.5 text-[10px] font-mono font-bold text-text-main outline-none focus:border-brand-500" />
              <span className="text-[9px] font-black uppercase text-text-dim">
                {DIAS.find(d => d.id === diaSemana)?.label}
              </span>
            </div>
            {modoMonitoreo && (
              <div className="flex items-center gap-2 flex-wrap">
                <select value={monitorBranch} onChange={e => setMonitorBranch(e.target.value)}
                  className="bg-bg-accent border border-border-dim rounded px-3 py-1.5 text-[10px] font-black uppercase text-text-main outline-none focus:border-brand-500 cursor-pointer">
                  {branches.filter(b => b.id !== 'all').map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
                <select value={monitorRol} onChange={e => setMonitorRol(e.target.value)}
                  className="bg-bg-accent border border-border-dim rounded px-3 py-1.5 text-[10px] font-black uppercase text-text-main outline-none focus:border-brand-500 cursor-pointer">
                  {rolesConTareas.length === 0 && <option value="">Sin roles con check-list</option>}
                  {rolesConTareas.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
                </select>
              </div>
            )}
            {totalHoy > 0 && (
              <div className="flex items-center gap-2">
                <span className="text-[9px] font-black uppercase text-text-dim">Cumplimiento</span>
                <span className={cn("text-sm font-mono font-black",
                  pct === 100 ? "text-emerald-500" : pct >= 50 ? "text-amber-500" : "text-red-500")}>
                  {cumplidas}/{totalHoy} · {pct}%
                </span>
              </div>
            )}
          </div>

          {loading ? (
            <p className="text-center text-[10px] font-bold uppercase text-text-dim py-8">Cargando…</p>
          ) : tareasVista.length === 0 && periodicasVista.length === 0 ? (
            <p className="text-center text-[10px] font-bold uppercase text-text-dim py-10">
              {modoMonitoreo ? 'Este rol no tiene tareas cargadas.' : 'No hay tareas cargadas para este día.'}
            </p>
          ) : tareasVista.length === 0 ? (
            <p className="text-[9px] font-bold uppercase text-text-dim px-1">Sin check-lists diarios para este día.</p>
          ) : (
            <div className="space-y-3">
              {tareasVistaPorCat.map(([cat, lista]) => {
                const hechasCat = lista.filter(t => marcas[t.id]?.done).length;
                const completaCat = hechasCat === lista.length;
                const abierto = tipoAbierto(cat);
                return (
                  <div key={cat} className="bg-bg-card border border-border-dim rounded-lg overflow-hidden">
                    {/* Encabezado del tipo de check-list: muestra progreso, abre/cierra */}
                    <button type="button" onClick={() => toggleTipo(cat)}
                      className={cn("w-full flex items-center gap-3 px-4 py-3 text-left transition-all hover:bg-bg-accent",
                        completaCat ? "bg-emerald-500/5" : "")}>
                      <ChevronRight size={16} className={cn("text-text-dim shrink-0 transition-transform", abierto && "rotate-90")} />
                      <ListChecks size={15} className="text-violet-500 shrink-0" />
                      <span className="flex-1 text-[12px] font-black uppercase tracking-wide text-text-main">
                        Check-List de {cat}
                      </span>
                      {completaCat && <Check size={14} className="text-emerald-500 shrink-0" strokeWidth={3} />}
                      <span className={cn("text-[11px] font-mono font-black shrink-0",
                        completaCat ? "text-emerald-500" : hechasCat > 0 ? "text-amber-500" : "text-text-dim")}>
                        {hechasCat}/{lista.length}
                      </span>
                    </button>
                    {/* Al abrir: tareas separadas por turno (Mañana / Tarde) */}
                    {abierto && (
                      <div className="px-3 pb-3 pt-1 space-y-3 border-t border-border-dim">
                        {porTurno(lista).map(([turno, tl]) => {
                          const hechasTu = tl.filter(t => marcas[t.id]?.done).length;
                          return (
                            <div key={turno} className="space-y-2">
                              <div className="flex items-center justify-between pt-1">
                                <span className={cn("text-[9px] font-black uppercase tracking-widest flex items-center gap-1.5",
                                  turno === 'Mañana' ? "text-amber-600" : turno === 'Tarde' ? "text-blue-500" : "text-text-dim")}>
                                  <Clock size={11} /> {turno}
                                </span>
                                <span className={cn("text-[9px] font-mono font-black",
                                  hechasTu === tl.length ? "text-emerald-500" : hechasTu > 0 ? "text-amber-500" : "text-text-dim")}>
                                  {hechasTu}/{tl.length}
                                </span>
                              </div>
                              {tl.map(filaDiaria)}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* ─── PERIÓDICAS (semanales / mensuales): tilda el subordinado · el líder solo monitorea ─── */}
          {(semanalesVista.length > 0 || mensualesVista.length > 0) && (
            <div className="space-y-4 pt-2">
              {([
                { titulo: 'Semanales', desc: 'Una vez por semana', lista: semanalesVista, color: 'emerald' },
                { titulo: 'Mensuales', desc: 'Una vez por mes', lista: mensualesVista, color: 'blue' },
              ] as const).filter(g => g.lista.length > 0).map(grupo => (
                <div key={grupo.titulo} className="space-y-2">
                  <p className={cn("text-[9px] font-black uppercase tracking-widest border-b pb-1",
                    grupo.color === 'emerald' ? "text-emerald-500 border-emerald-500/30" : "text-blue-500 border-blue-500/30")}>
                    {grupo.titulo} · {grupo.desc} ({grupo.lista.length})
                  </p>
                  {grupo.lista.map((t: Tarea) => {
                    const marca = periodicaHecha(t);
                    const hecha = !!marca;
                    return (
                      <div key={t.id}
                        onClick={() => { if (!modoMonitoreo) togglePeriodica(t); }}
                        className={cn(
                          "flex items-center gap-3 p-3.5 rounded-lg border transition-all",
                          modoMonitoreo ? "cursor-default" : "cursor-pointer",
                          hecha
                            ? "bg-emerald-500/5 border-emerald-500/30"
                            : modoMonitoreo
                              ? "bg-red-500/5 border-red-500/30"
                              : "bg-bg-card border-border-dim hover:border-brand-500/40"
                        )}>
                        <div className={cn(
                          "w-5 h-5 rounded border-2 flex items-center justify-center shrink-0 transition-all",
                          hecha ? "bg-emerald-500 border-emerald-500" : modoMonitoreo ? "border-red-500/50" : "border-border-dim"
                        )}>
                          {hecha && <Check size={13} className="text-white" strokeWidth={3} />}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className={cn("text-[11px] font-bold uppercase",
                            hecha ? "text-text-dim line-through" : "text-text-main")}>{t.task}</p>
                          {hecha ? (
                            <p className="text-[8px] font-bold uppercase text-emerald-600 mt-0.5">
                              Cumplida {marca.date === fecha ? 'hoy' : `el ${String(marca.date).split('-').reverse().slice(0, 2).join('/')}`}{marca.marked_by ? ` · ${marca.marked_by}` : ''}
                            </p>
                          ) : (
                            <p className={cn("text-[8px] font-black uppercase mt-0.5", modoMonitoreo ? "text-red-500" : "text-text-dim")}>Pendiente del período</p>
                          )}
                        </div>
                        {(() => {
                          const esTodas = !t.branch_id || t.branch_id === 'all';
                          const suc = esTodas ? 'Todas' : (branches.find(b => b.id === t.branch_id)?.name || t.branch_id);
                          return (
                            <span className={cn(
                              "text-[8px] font-black uppercase px-2 py-0.5 rounded shrink-0 flex items-center gap-1",
                              esTodas ? "text-text-dim bg-bg-accent border border-border-dim" : "text-brand-500 bg-brand-500/10"
                            )}>
                              <Users size={9} /> {suc}
                            </span>
                          );
                        })()}
                        {t.time && (
                          <span className="text-[9px] font-mono font-black text-text-dim flex items-center gap-1 shrink-0">
                            <Clock size={11} /> {t.time}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ─── MI SEMANA (tablero semanal) ─── */}
      {activeTab === 'semana' && puedeArmar && (
        <LiderSemanaView role={miRol} roleLabel={currentUserRole} ownerName={currentUserName} isReadOnly={isReadOnly} />
      )}

      {/* ─── BIBLIOTECA (Funciones → Tareas → Descripción) ─── */}
      {activeTab === 'biblioteca' && puedeArmar && (
        <LiderBibliotecaView role={miRol} roleLabel={currentUserRole} isReadOnly={isReadOnly} />
      )}

      {/* ─── CHECK-LISTS CREADOS (vista de lo armado, por tipo y por rol) ─── */}
      {activeTab === 'creados' && puedeArmar && (
        <div className="space-y-4">
          <div className="bg-bg-card border border-border-dim rounded-lg p-4 flex items-center gap-2 flex-wrap">
            <ListChecks size={16} className="text-brand-500" />
            <span className="text-[11px] font-black uppercase tracking-widest text-text-main">Check-Lists creados</span>
            <span className="text-[8px] font-bold uppercase text-text-dim">(todo lo armado, agrupado por tipo y por rol)</span>
          </div>

          {/* Sucursales donde NO aplica cada rol (ej. jefe de cocina NO en Almacen) */}
          {!isReadOnly && (rolesDisponibles.length > 0 || creados.length > 0) && (() => {
            // Todos los roles operativos (aunque todavía no tengan check-list armado) + los armados.
            const rolesUnicos = Array.from(new Set([
              ...rolesDisponibles.map(r => r.id),
              ...creados.flatMap(c => c.roles.map(r => r.role)),
            ])).sort((a, b) => nombreRol(a).localeCompare(nombreRol(b)));
            const sucs = branches.filter(b => b.id !== 'all');
            return (
              <details className="bg-bg-sidebar border border-border-dim rounded-lg p-4 group">
                <summary className="flex items-center gap-2 flex-wrap cursor-pointer list-none">
                  <ChevronRight size={14} className="text-text-dim transition-transform group-open:rotate-90" />
                  <Users size={14} className="text-amber-500" />
                  <span className="text-[11px] font-black uppercase tracking-widest text-text-main">Sucursales donde NO aplica un rol</span>
                  <span className="text-[8px] font-bold uppercase text-text-dim">(tocá una sucursal para excluir ese rol · no recibe check-list ni avisos ahí)</span>
                </summary>
                <div className="mt-3 space-y-2">
                  {rolesUnicos.map(role => (
                    <div key={role} className="bg-bg-card border border-border-dim rounded px-3 py-2">
                      <div className="flex items-center gap-2 mb-1.5">
                        <span className="text-[10px] font-black uppercase text-text-main">{nombreRol(role)}</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {sucs.map(b => {
                          const excl = estaExcluido(role, b.id);
                          return (
                            <button key={b.id} type="button" onClick={() => toggleExcluir(role, b.id)}
                              title={excl ? 'Excluida (tocá para incluir)' : 'Aplica (tocá para excluir)'}
                              className={cn("px-2.5 py-1 rounded text-[9px] font-black uppercase border transition-all flex items-center gap-1",
                                excl
                                  ? "bg-red-500/15 text-red-600 border-red-500/40 line-through"
                                  : "bg-bg-accent text-text-dim border-border-dim hover:border-amber-500/50")}>
                              {excl && <X size={10} />} {b.name}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                  <p className="text-[8px] font-bold uppercase text-text-dim opacity-70">En rojo = excluida. El rol no opera ahí: esa sucursal no recibe ese check-list ni sus avisos de vencido.</p>
                </div>
              </details>
            );
          })()}

          {/* Roles que comparten check-list (si uno lo completa, cuenta para todos) */}
          {!isReadOnly && rolesDisponibles.length > 0 && (
            <details className="bg-bg-sidebar border border-border-dim rounded-lg p-4 group">
              <summary className="flex items-center gap-2 flex-wrap cursor-pointer list-none">
                <ChevronRight size={14} className="text-text-dim transition-transform group-open:rotate-90" />
                <Users size={14} className="text-emerald-500" />
                <span className="text-[11px] font-black uppercase tracking-widest text-text-main">Roles que comparten check-list</span>
                <span className="text-[8px] font-bold uppercase text-text-dim">(ej. el cajero reemplaza al encargado · si uno lo completa, cuenta para todos en esa sucursal)</span>
              </summary>
              <div className="mt-3 space-y-2">
                <div className="flex flex-wrap gap-1.5">
                  {rolesDisponibles.map(r => {
                    const on = estaEnGrupo(r.id);
                    return (
                      <button key={r.id} type="button" onClick={() => toggleLink(r.id)}
                        title={on ? 'Comparte check-list (tocá para quitar)' : 'No comparte (tocá para agregar)'}
                        className={cn("px-2.5 py-1 rounded text-[9px] font-black uppercase border transition-all flex items-center gap-1",
                          on
                            ? "bg-emerald-500/15 text-emerald-600 border-emerald-500/40"
                            : "bg-bg-accent text-text-dim border-border-dim hover:border-emerald-500/50")}>
                        {on && <Check size={10} />} {r.name}
                      </button>
                    );
                  })}
                </div>
                <p className="text-[8px] font-bold uppercase text-text-dim opacity-70">En verde = comparten el mismo check-list. Si uno completa una tarea, queda completada para todos en la misma sucursal (y no dispara el aviso de vencido al otro).</p>
              </div>
            </details>
          )}

          {creados.length === 0 && (
            <div className="bg-bg-sidebar border border-border-dim rounded-lg p-8 text-center">
              <p className="text-[10px] font-bold uppercase text-text-dim">Todavía no hay check-lists armados. Andá a «Armar Check-Lists» para asignar preguntas.</p>
            </div>
          )}

          {creados.map(({ tipo, label, roles, totalPreg, turnos }) => (
            <div key={tipo} className="bg-bg-sidebar border border-border-dim rounded-lg p-4 space-y-3">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-violet-500">●</span>
                <h3 className="text-[12px] font-black uppercase tracking-widest text-text-main">Check-List de {label}</h3>
                {!isReadOnly && (
                  <button type="button" onClick={() => renombrarTipo(tipo, label)}
                    className="text-text-dim hover:text-brand-500 shrink-0" title="Renombrar este check-list">
                    <Pencil size={13} />
                  </button>
                )}
                <span className="text-[8px] font-black uppercase text-text-dim">{roles.length} rol(es) · {totalPreg} preguntas</span>
              </div>

              {/* Hora tope por turno: pasada la hora, el operativo no puede completar y se marca "vencido" */}
              {!isReadOnly && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 bg-bg-accent/50 border border-border-dim rounded px-3 py-2">
                  <span className="flex items-center gap-1.5 text-[8px] font-black uppercase tracking-widest text-text-dim">
                    <Clock size={12} className="text-amber-500" /> Hora tope
                  </span>
                  {turnos.map(tu => (
                    <label key={tu || 'todos'} className="flex items-center gap-1.5">
                      <span className="text-[9px] font-black uppercase text-text-main">{tu || 'Todos'}:</span>
                      <input type="time"
                        value={deadlines.find(d => d.categoria.toLowerCase() === tipo.toLowerCase() && (d.turno || '') === (tu || ''))?.deadline || ''}
                        onChange={e => guardarDeadline(tipo, tu, e.target.value)}
                        className="w-28 bg-bg-card border border-border-dim rounded px-2 py-1 text-[10px] font-mono font-bold text-text-main outline-none focus:border-brand-500" />
                    </label>
                  ))}
                  <span className="text-[7px] font-bold uppercase text-text-dim opacity-70">Vacío = sin límite</span>
                </div>
              )}

              <div className="space-y-2">
                {roles.map(({ role, preguntas }) => {
                  const k = `${tipo}|${role}`;
                  const abierto = creadosAbierto.has(k);
                  return (
                    <div key={k} className="bg-bg-card border border-border-dim rounded">
                      <div className="w-full flex items-center gap-2 px-3 py-2">
                        <button type="button" onClick={() => toggleCreado(k)} className="flex-1 flex items-center gap-2 text-left">
                          <ChevronRight size={14} className={cn("text-text-dim transition-transform shrink-0", abierto && "rotate-90")} />
                          <Users size={13} className="text-brand-500 shrink-0" />
                          <span className="text-[11px] font-black uppercase text-text-main">{nombreRol(role)}</span>
                          <span className="text-[8px] font-black uppercase text-text-dim">({preguntas.length})</span>
                        </button>
                        {!isReadOnly && (editandoRolGrupo === k ? (
                          <select autoFocus defaultValue=""
                            onChange={e => cambiarRolGrupo(tipo, role, e.target.value)}
                            className="bg-bg-card border border-brand-500 rounded px-2 py-1 text-[10px] font-bold text-text-main outline-none shrink-0 max-w-[10rem]">
                            <option value="">Mover a…</option>
                            {rolesDisponibles.filter(r => r.id !== role).map(r => (
                              <option key={r.id} value={r.id}>{r.name}</option>
                            ))}
                          </select>
                        ) : (
                          <button type="button" onClick={() => setEditandoRolGrupo(k)}
                            className="text-text-dim hover:text-brand-500 shrink-0" title="Cambiar el rol de este check-list">
                            <Pencil size={13} />
                          </button>
                        ))}
                        {!isReadOnly && (editandoRolGrupo === k ? (
                          <button type="button" onClick={() => setEditandoRolGrupo(null)}
                            className="text-text-dim hover:text-red-500 shrink-0" title="Cancelar">
                            <X size={14} />
                          </button>
                        ) : (
                          <button type="button" onClick={() => borrarGrupo(tipo, role)}
                            className="text-text-dim hover:text-red-500 shrink-0" title="Eliminar este check-list para este rol">
                            <Trash2 size={13} />
                          </button>
                        ))}
                      </div>
                      {abierto && (
                        <div className="px-3 pb-3 pt-0 space-y-1">
                          {preguntas.map((p, i) => (
                            <div key={i} className="flex items-start gap-2 bg-bg-accent/50 border border-border-dim/60 rounded px-2.5 py-1.5">
                              <Check size={12} className="text-brand-500 mt-0.5 shrink-0" />
                              <span className="flex-1 text-[11px] font-bold text-text-main">{p.task}</span>
                              {p.turnos.length > 0 && (
                                <span className="flex gap-1 shrink-0">
                                  {p.turnos.map(tu => (
                                    <span key={tu} className="text-[7px] font-black uppercase bg-amber-500/15 text-amber-600 border border-amber-500/30 rounded px-1.5 py-0.5">{tu}</span>
                                  ))}
                                </span>
                              )}
                              {!isReadOnly && (
                                <button type="button" onClick={() => borrarTareaCreado(tipo, role, p.task)}
                                  className="text-text-dim hover:text-red-500 shrink-0 mt-0.5" title="Eliminar esta tarea">
                                  <Trash2 size={12} />
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ─── ARMAR CHECK-LIST ─── */}
      {activeTab === 'armar' && puedeArmar && (
        <div className="space-y-4">
          {/* Selector de roles (uno o varios) cuyo check-list se está armando */}
          <div className="bg-bg-card border border-brand-500/30 rounded-lg p-4 space-y-2">
            <div className="flex items-center gap-2">
              <Users size={15} className="text-brand-500" />
              <span className="text-[10px] font-black uppercase tracking-widest text-text-main">Armar el check-list de:</span>
              <span className="text-[8px] font-bold uppercase text-text-dim">(podés elegir varios, ej. Encargado y Cajero)</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {rolesDestino.map(rid => (
                <span key={rid} className="flex items-center gap-1 bg-brand-500/10 text-brand-500 border border-brand-500/30 rounded px-2 py-1 text-[10px] font-black uppercase">
                  {nombreRol(rid)}
                  <button onClick={() => setRolesDestino(prev => prev.filter(x => x !== rid))} className="hover:text-red-500"><X size={11} /></button>
                </span>
              ))}
              <select value="" onChange={e => { const v = e.target.value; if (v && !rolesDestino.includes(v)) setRolesDestino(prev => [...prev, v]); }}
                className="bg-bg-accent border border-border-dim rounded px-3 py-1.5 text-[10px] font-black uppercase text-text-main outline-none focus:border-brand-500 cursor-pointer">
                <option value="">+ Agregar rol…</option>
                {rolesDisponibles.filter(r => !rolesDestino.includes(r.id)).map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </div>
          </div>

          {/* Avisos por tipo de check-list (una perilla por check-list, no por tarea) */}
          <div className="bg-bg-card border border-border-dim rounded-lg p-4 space-y-2.5">
            <div className="flex items-center gap-2 flex-wrap">
              <Bell size={15} className="text-emerald-600" />
              <span className="text-[10px] font-black uppercase tracking-widest text-text-main">Avisos por check-list</span>
              <span className="text-[8px] font-bold uppercase text-text-dim">(al completarse, avisa por mail al líder según las reglas configuradas)</span>
            </div>
            <div className="space-y-1.5">
              {categorias.length === 0 && (
                <p className="text-[9px] font-bold uppercase text-text-dim">No hay tipos de check-list cargados.</p>
              )}
              {categorias.map(c => (
                <div key={c.id} className="flex items-center justify-between gap-2 bg-bg-accent border border-border-dim rounded px-3 py-2">
                  <span className="text-[11px] font-black uppercase text-text-main flex items-center gap-2">
                    <span className="text-violet-500">●</span> Check-List de {c.name}
                  </span>
                  <button type="button" onClick={() => toggleCategoriaAvisa(c)} className="flex items-center gap-2 shrink-0">
                    <span className={cn("text-[9px] font-black uppercase", c.notify_on_complete ? "text-emerald-600" : "text-text-dim")}>
                      {c.notify_on_complete ? 'Avisa' : 'No avisa'}
                    </span>
                    <span className={cn("relative inline-flex h-4 w-7 items-center rounded-full transition-colors", c.notify_on_complete ? "bg-emerald-500" : "bg-border-dim")}>
                      <span className={cn("inline-block h-3 w-3 transform rounded-full bg-white transition-transform", c.notify_on_complete ? "translate-x-3.5" : "translate-x-0.5")} />
                    </span>
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Alta */}
          <div className="bg-bg-sidebar border border-border-dim rounded-lg p-5 space-y-3">
            <h3 className="text-[10px] font-black uppercase tracking-widest text-brand-500 flex items-center gap-2">
              <Plus size={14} /> Asignar preguntas a {rolesDestinoLabel}
            </h3>

            {/* Paso 1: elegir el tipo de check-list (filtra el banco de preguntas) */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[8px] font-black uppercase text-text-dim tracking-widest mr-1">Check-List:</span>
              <select value={nuevaCategoria} onChange={e => { setNuevaCategoria(e.target.value); setPreguntasSel(new Set()); }}
                className="bg-bg-accent border border-border-dim rounded px-3 py-1.5 text-[10px] font-black uppercase text-text-main outline-none focus:border-brand-500 cursor-pointer">
                {categorias.length === 0 && <option value="General">General</option>}
                {!categorias.some(c => c.name === 'General') && <option value="General">General</option>}
                {categorias.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
              </select>
              <span className="text-[8px] font-bold uppercase text-text-dim">Las preguntas nuevas se cargan en la pestaña Biblioteca.</span>
            </div>

            {/* Paso 2: elegir las preguntas del banco (filtradas por tipo) */}
            {(() => {
              const delTipo = biblioteca.filter(p => (p.categoria || '').trim().toLowerCase() === (nuevaCategoria || '').trim().toLowerCase());
              const q = busquedaPreg.trim().toLowerCase();
              const visibles = q ? delTipo.filter(p => p.task.toLowerCase().includes(q)) : delTipo;
              return (
                <div className="space-y-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <div className="relative flex-1 min-w-[220px]">
                      <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-text-dim" />
                      <input type="text" value={busquedaPreg} onChange={e => setBusquedaPreg(e.target.value)}
                        placeholder="Buscar pregunta…"
                        className="w-full bg-bg-accent border border-border-dim rounded pl-8 pr-3 py-2 text-[11px] font-bold text-text-main outline-none focus:border-brand-500" />
                    </div>
                    <span className="text-[8px] font-black uppercase text-text-dim">{preguntasSel.size} elegida(s) · {delTipo.length} en el banco</span>
                    {visibles.length > 0 && (
                      <button type="button"
                        onClick={() => setPreguntasSel(prev => {
                          const next = new Set(prev);
                          const allSel = visibles.every(p => next.has(p.id));
                          visibles.forEach(p => allSel ? next.delete(p.id) : next.add(p.id));
                          return next;
                        })}
                        className="px-2.5 py-1 rounded text-[8px] font-black uppercase border border-border-dim text-text-dim hover:text-brand-500 hover:border-brand-500/50 transition-all">
                        {visibles.every(p => preguntasSel.has(p.id)) ? 'Ninguna' : 'Todas'}
                      </button>
                    )}
                  </div>
                  <div className="max-h-64 overflow-y-auto space-y-1 border border-border-dim rounded p-2 bg-bg-accent/40">
                    {delTipo.length === 0 && (
                      <p className="text-[9px] font-bold uppercase text-text-dim opacity-70 py-2 px-1">
                        No hay preguntas cargadas para este tipo. Cargalas en la pestaña Biblioteca.
                      </p>
                    )}
                    {delTipo.length > 0 && visibles.length === 0 && (
                      <p className="text-[9px] font-bold uppercase text-text-dim opacity-70 py-2 px-1">Sin resultados para «{busquedaPreg}».</p>
                    )}
                    {visibles.map(p => {
                      const sel = preguntasSel.has(p.id);
                      return (
                        <button key={p.id} type="button" onClick={() => togglePregunta(p.id)}
                          className={cn("w-full flex items-center gap-2 text-left rounded px-2.5 py-1.5 border transition-all",
                            sel ? "bg-brand-500/10 border-brand-500/40" : "bg-bg-card border-border-dim hover:border-brand-500/30")}>
                          <span className={cn("shrink-0 w-4 h-4 rounded border flex items-center justify-center",
                            sel ? "bg-brand-500 border-brand-500" : "border-border-dim")}>
                            {sel && <Check size={11} className="text-white" />}
                          </span>
                          <span className="flex-1 text-[11px] font-bold text-text-main">{p.task}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            {/* Tipo de tarea */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[8px] font-black uppercase text-text-dim tracking-widest mr-1">Tipo:</span>
              {(['diaria', 'semanal', 'mensual'] as const).map(t => (
                <button key={t} type="button" onClick={() => setNuevoTipo(t)}
                  className={cn("px-3 py-1 rounded text-[9px] font-black uppercase border transition-all",
                    nuevoTipo === t ? "bg-brand-500 text-white border-brand-500" : "bg-bg-accent text-text-dim border-border-dim hover:border-brand-500/50")}>
                  {t}
                </button>
              ))}
            </div>

            {/* Turno + días: solo para diarias */}
            {nuevoTipo === 'diaria' && (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[8px] font-black uppercase text-text-dim tracking-widest mr-1">Turno:</span>
                  {(['Mañana', 'Tarde'] as const).map(tu => (
                    <button key={tu} type="button" onClick={() => setNuevoTurno(tu)}
                      className={cn("px-3 py-1 rounded text-[9px] font-black uppercase border transition-all",
                        nuevoTurno === tu ? "bg-amber-500 text-white border-amber-500" : "bg-bg-accent text-text-dim border-border-dim hover:border-amber-500/50")}>
                      {tu}
                    </button>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[8px] font-black uppercase text-text-dim tracking-widest mr-1">Días:</span>
                  {DIAS.map(d => (
                    <button key={d.id} type="button" onClick={() => toggleDia(d.id)}
                      className={cn("px-2.5 py-1 rounded text-[9px] font-black uppercase border transition-all",
                        nuevosDias.includes(d.id)
                          ? "bg-brand-500 text-white border-brand-500"
                          : "bg-bg-accent text-text-dim border-border-dim hover:border-brand-500/50")}>
                      {d.short}
                    </button>
                  ))}
                  <button type="button"
                    onClick={() => setNuevosDias(nuevosDias.length === DIAS.length ? [] : DIAS.map(d => d.id))}
                    className="ml-1 px-2.5 py-1 rounded text-[9px] font-black uppercase border border-border-dim text-text-dim hover:text-brand-500 hover:border-brand-500/50 transition-all">
                    {nuevosDias.length === DIAS.length ? 'Ninguno' : 'Todos'}
                  </button>
                </div>
              </>
            )}

            {/* Sucursales (una o varias, o Todas) */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[8px] font-black uppercase text-text-dim tracking-widest mr-1">Sucursales:</span>
              <button type="button" onClick={() => toggleSucursal('all')}
                className={cn("px-2.5 py-1 rounded text-[9px] font-black uppercase border transition-all",
                  nuevasSucursales.includes('all') ? "bg-brand-500 text-white border-brand-500" : "bg-bg-accent text-text-dim border-border-dim hover:border-brand-500/50")}>
                Todas
              </button>
              {branches.filter(b => b.id !== 'all').map(b => (
                <button key={b.id} type="button" onClick={() => toggleSucursal(b.id)}
                  className={cn("px-2.5 py-1 rounded text-[9px] font-black uppercase border transition-all",
                    nuevasSucursales.includes(b.id) ? "bg-brand-500 text-white border-brand-500" : "bg-bg-accent text-text-dim border-border-dim hover:border-brand-500/50")}>
                  {b.name}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input type="time" value={nuevaHora} onChange={e => setNuevaHora(e.target.value)}
                className="w-28 bg-bg-accent border border-border-dim rounded px-3 py-2 text-[10px] font-mono font-bold text-text-main outline-none focus:border-brand-500" />
              <button onClick={agregarTarea} disabled={preguntasSel.size === 0}
                className="flex-1 min-w-[120px] bg-brand-500 hover:bg-brand-600 text-white rounded px-3 py-2 text-[9px] font-black uppercase transition-all disabled:opacity-40">
                Asignar {preguntasSel.size > 0 ? `(${preguntasSel.size})` : ''}
              </button>
            </div>
            <p className="text-[8px] font-bold uppercase text-text-dim opacity-70">
              {nuevoTipo === 'diaria'
                ? 'Diaria: se repite en los días elegidos, en el turno indicado. La hora es opcional.'
                : nuevoTipo === 'semanal'
                  ? 'Semanal: se cumple una vez por semana (cualquier día). La hora es opcional.'
                  : 'Mensual: se cumple una vez por mes (cualquier día). La hora es opcional.'}
            </p>
          </div>

          {/* Listado: un bloque por cada rol seleccionado */}
          {rolesDestino.map(roleId => {
            const lista = tareasDeRol(roleId);
            const esDiaria = (t: Tarea) => t.tipo === 'diaria' || (!t.tipo && t.weekday != null);
            const semanales = lista.filter(t => t.tipo === 'semanal');
            const mensuales = lista.filter(t => t.tipo === 'mensual');
            return (
              <div key={roleId} className="bg-bg-sidebar border border-border-dim rounded-lg p-5 space-y-4">
                <h3 className="text-[10px] font-black uppercase tracking-widest text-brand-500 flex items-center gap-2">
                  <ListChecks size={14} /> Check-List de {nombreRol(roleId)} ({lista.length})
                </h3>
                {lista.length === 0 ? (
                  <p className="text-center text-[10px] font-bold uppercase text-text-dim py-6">
                    Todavía no cargaste ninguna tarea para este rol.
                  </p>
                ) : (
                  <>
                    {DIAS.map(dia => {
                      const delDia = lista.filter(t => esDiaria(t) && t.weekday === dia.id);
                      if (delDia.length === 0) return null;
                      return (
                        <div key={dia.id} className="space-y-1.5">
                          <p className="text-[9px] font-black uppercase tracking-widest text-text-dim border-b border-border-dim/40 pb-1">
                            {dia.label} ({delDia.length})
                          </p>
                          {delDia.map(filaTareaArmado)}
                        </div>
                      );
                    })}
                    {semanales.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-[9px] font-black uppercase tracking-widest text-emerald-500 border-b border-emerald-500/30 pb-1">Semanales ({semanales.length})</p>
                        {semanales.map(filaTareaArmado)}
                      </div>
                    )}
                    {mensuales.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-[9px] font-black uppercase tracking-widest text-blue-500 border-b border-blue-500/30 pb-1">Mensuales ({mensuales.length})</p>
                        {mensuales.map(filaTareaArmado)}
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </motion.div>
  );
}
