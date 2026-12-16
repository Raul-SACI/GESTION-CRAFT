/**
 * SPDX-License-Identifier: Apache-2.0
 * Biblioteca de Funciones → Tareas → Descripción del líder (por rol, editable).
 * Etapa 1 del tablero semanal de líderes: acá se define QUÉ tareas existen (agrupadas por
 * función) para después, en la planificación semanal, asignarlas a los días.
 */
import { useState, useEffect, type ChangeEvent } from 'react';
import { motion } from 'motion/react';
import { Plus, Trash2, Edit2, X, Save, Layers, Loader2, ListChecks, FileText, Download, Upload, AlertTriangle, Bell, Tag } from 'lucide-react';
import * as XLSX from 'xlsx';
import { cn } from '../lib/utils';
import { supabase } from '../lib/supabase';

interface Funcion { id: string; role: string; name: string; orden?: number; }
interface Tarea { id: string; funcion_id: string; role: string; title: string; description: string | null; orden?: number; }
interface Categoria { id: number; name: string; sort_order: number; active: boolean; notify_on_complete?: boolean; }
interface Pregunta { id: number; categoria: string; task: string; orden: number; }

const uid = () => `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;

export default function LiderBibliotecaView({
  role, roleLabel, isReadOnly = false,
}: { role: string; roleLabel?: string; isReadOnly?: boolean }) {
  const [funciones, setFunciones] = useState<Funcion[]>([]);
  const [tareas, setTareas] = useState<Tarea[]>([]);
  const [loading, setLoading] = useState(true);

  const [nuevaFuncion, setNuevaFuncion] = useState('');
  const [editFuncion, setEditFuncion] = useState<{ id: string; name: string } | null>(null);

  const [addTareaFor, setAddTareaFor] = useState<string | null>(null);
  const [nuevoTitulo, setNuevoTitulo] = useState('');
  const [nuevaDesc, setNuevaDesc] = useState('');
  const [editTarea, setEditTarea] = useState<{ id: string; title: string; description: string } | null>(null);

  // Tipos de check-list (categorías) — lista global, compartida por todos los roles
  const [categorias, setCategorias] = useState<Categoria[]>([]);
  const [nuevaCat, setNuevaCat] = useState('');
  const [editCat, setEditCat] = useState<{ id: number; name: string } | null>(null);

  // Repositorio de preguntas por tipo de check-list (global, compartido)
  const [preguntas, setPreguntas] = useState<Pregunta[]>([]);
  const [nuevaPregCat, setNuevaPregCat] = useState('');
  const [nuevaPregunta, setNuevaPregunta] = useState('');
  const [editPreg, setEditPreg] = useState<{ id: number; task: string; categoria: string } | null>(null);

  // Importación desde Excel
  const [importFileName, setImportFileName] = useState('');
  const [importParsed, setImportParsed] = useState<{ funcion: string; tarea: string; descripcion: string }[]>([]);
  const [importando, setImportando] = useState(false);

  const cargar = async () => {
    setLoading(true);
    try {
      const [{ data: fx }, { data: tk }] = await Promise.all([
        supabase.from('lider_funciones').select('*').eq('role', role).order('orden').order('created_at'),
        supabase.from('lider_tareas').select('*').eq('role', role).order('orden').order('created_at'),
      ]);
      setFunciones((fx as Funcion[]) || []);
      setTareas((tk as Tarea[]) || []);
    } catch { setFunciones([]); setTareas([]); }
    setLoading(false);
  };
  useEffect(() => { if (role) cargar(); }, [role]);

  // ─── Tipos de check-list (categorías, global) ───
  const cargarCategorias = async () => {
    try {
      const { data } = await supabase.from('checklist_categorias').select('*').order('sort_order');
      setCategorias((data as Categoria[]) || []);
    } catch { setCategorias([]); }
  };
  useEffect(() => { cargarCategorias(); }, []);

  const agregarCategoria = async () => {
    if (isReadOnly) return;
    const name = nuevaCat.trim();
    if (!name) return;
    if (categorias.some(c => c.name.toLowerCase() === name.toLowerCase())) {
      alert('Ya existe un tipo de check-list con ese nombre.'); return;
    }
    const maxOrder = categorias.reduce((m, c) => Math.max(m, c.sort_order), 0);
    const { error } = await supabase.from('checklist_categorias').insert({ name, sort_order: maxOrder + 1, active: true });
    if (error) { alert('Error al crear el tipo: ' + error.message); return; }
    setNuevaCat('');
    await cargarCategorias();
  };

  const guardarNombreCategoria = async () => {
    if (!editCat) return;
    const name = editCat.name.trim();
    if (!name) return;
    const { error } = await supabase.from('checklist_categorias').update({ name }).eq('id', editCat.id);
    if (error) { alert('Error: ' + error.message); return; }
    setEditCat(null);
    await cargarCategorias();
  };

  const toggleAvisaCategoria = async (c: Categoria) => {
    if (isReadOnly) return;
    const { error } = await supabase.from('checklist_categorias').update({ notify_on_complete: !c.notify_on_complete }).eq('id', c.id);
    if (error) { alert('Error al guardar el aviso: ' + error.message); return; }
    await cargarCategorias();
  };

  const toggleActivaCategoria = async (c: Categoria) => {
    if (isReadOnly) return;
    const { error } = await supabase.from('checklist_categorias').update({ active: !c.active }).eq('id', c.id);
    if (error) { alert('Error: ' + error.message); return; }
    await cargarCategorias();
  };

  const borrarCategoria = async (c: Categoria) => {
    if (isReadOnly) return;
    if (c.name === 'General') { alert('El tipo "General" no se puede eliminar (es el tipo por defecto).'); return; }
    if (!window.confirm(`¿Eliminar el tipo "${c.name}"?\nLas tareas que ya lo usan quedan con ese nombre, pero no aparecerá más en la lista.`)) return;
    const { error } = await supabase.from('checklist_categorias').delete().eq('id', c.id);
    if (error) { alert('Error al eliminar: ' + error.message); return; }
    await cargarCategorias();
  };

  // ─── Repositorio de preguntas por tipo ───
  const cargarPreguntas = async () => {
    try {
      const { data } = await supabase.from('checklist_biblioteca').select('*').order('categoria').order('orden').limit(20000);
      setPreguntas((data as Pregunta[]) || []);
    } catch { setPreguntas([]); }
  };
  useEffect(() => { cargarPreguntas(); }, []);

  const agregarPregunta = async () => {
    if (isReadOnly) return;
    const task = nuevaPregunta.trim();
    const categoria = (nuevaPregCat || categorias[0]?.name || 'General').trim();
    if (!task) return;
    if (preguntas.some(p => p.categoria === categoria && p.task.toLowerCase() === task.toLowerCase())) {
      alert('Esa pregunta ya existe en ese tipo de check-list.'); return;
    }
    const maxOrden = preguntas.filter(p => p.categoria === categoria).reduce((m, p) => Math.max(m, p.orden), 0);
    const { error } = await supabase.from('checklist_biblioteca').insert({ categoria, task, orden: maxOrden + 1 });
    if (error) { alert('Error al agregar la pregunta: ' + error.message); return; }
    setNuevaPregunta('');
    await cargarPreguntas();
  };

  const guardarPregunta = async () => {
    if (!editPreg) return;
    const task = editPreg.task.trim();
    const categoria = (editPreg.categoria || '').trim();
    if (!task || !categoria) return;
    const original = preguntas.find(p => p.id === editPreg.id);
    const patch: any = { task, categoria };
    // Si se cambió de tipo, la mando al final de ese tipo.
    if (original && original.categoria !== categoria) {
      patch.orden = preguntas.filter(p => p.categoria === categoria).reduce((m, p) => Math.max(m, p.orden), 0) + 1;
    }
    const { error } = await supabase.from('checklist_biblioteca').update(patch).eq('id', editPreg.id);
    if (error) { alert('Error: ' + error.message); return; }
    setEditPreg(null);
    await cargarPreguntas();
  };

  const borrarPregunta = async (p: Pregunta) => {
    if (isReadOnly) return;
    if (!window.confirm('¿Eliminar esta pregunta del repositorio?\nLas tareas ya asignadas no se borran.')) return;
    const { error } = await supabase.from('checklist_biblioteca').delete().eq('id', p.id);
    if (error) { alert('Error al eliminar: ' + error.message); return; }
    await cargarPreguntas();
  };

  const agregarFuncion = async () => {
    if (isReadOnly) return;
    const name = nuevaFuncion.trim();
    if (!name) return;
    const row: Funcion = { id: uid(), role, name, orden: funciones.length };
    const { error } = await supabase.from('lider_funciones').insert(row);
    if (error) { alert('Error al crear la función: ' + error.message); return; }
    setNuevaFuncion('');
    setFunciones(p => [...p, row]);
  };

  const guardarNombreFuncion = async () => {
    if (!editFuncion) return;
    const name = editFuncion.name.trim();
    if (!name) return;
    const { error } = await supabase.from('lider_funciones').update({ name }).eq('id', editFuncion.id);
    if (error) { alert('Error: ' + error.message); return; }
    setFunciones(p => p.map(f => f.id === editFuncion.id ? { ...f, name } : f));
    setEditFuncion(null);
  };

  const borrarFuncion = async (id: string) => {
    if (isReadOnly) return;
    if (!window.confirm('¿Eliminar esta función y TODAS sus tareas?')) return;
    await supabase.from('lider_tareas').delete().eq('funcion_id', id);
    await supabase.from('lider_funciones').delete().eq('id', id);
    setTareas(p => p.filter(t => t.funcion_id !== id));
    setFunciones(p => p.filter(f => f.id !== id));
  };

  const agregarTarea = async (funcionId: string) => {
    if (isReadOnly) return;
    const title = nuevoTitulo.trim();
    if (!title) { alert('Escribí la tarea.'); return; }
    const row: Tarea = {
      id: uid(), funcion_id: funcionId, role, title,
      description: nuevaDesc.trim() || null,
      orden: tareas.filter(t => t.funcion_id === funcionId).length,
    };
    const { error } = await supabase.from('lider_tareas').insert(row);
    if (error) { alert('Error al crear la tarea: ' + error.message); return; }
    setTareas(p => [...p, row]);
    setNuevoTitulo(''); setNuevaDesc(''); setAddTareaFor(null);
  };

  const guardarTarea = async () => {
    if (!editTarea) return;
    const title = editTarea.title.trim();
    if (!title) return;
    const description = editTarea.description.trim() || null;
    const { error } = await supabase.from('lider_tareas').update({ title, description }).eq('id', editTarea.id);
    if (error) { alert('Error: ' + error.message); return; }
    setTareas(p => p.map(t => t.id === editTarea.id ? { ...t, title, description } : t));
    setEditTarea(null);
  };

  const borrarTarea = async (id: string) => {
    if (isReadOnly) return;
    if (!window.confirm('¿Eliminar esta tarea?')) return;
    await supabase.from('lider_tareas').delete().eq('id', id);
    setTareas(p => p.filter(t => t.id !== id));
  };

  // ─── Importar / plantilla ───
  const norm = (s: any) => String(s ?? '').trim().toUpperCase();

  const descargarPlantilla = () => {
    const aoa = [
      ['Función', 'Tarea', 'Descripción'],
      ['Controlar los indicadores de los encargados', 'Revisar que el encargado de BN haya cargado indicadores', 'Ingresar a la app y verificar horas, decomisos y ventas'],
      ['Controlar los indicadores de los encargados', 'Revisar que el encargado de BS haya cargado indicadores', 'Ingresar a la app y verificar horas, decomisos y ventas'],
      ['Supervisar la operación en salón', 'Recorrer las sucursales asignadas', 'Verificar limpieza, presentación y atención al cliente'],
    ];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 42 }, { wch: 48 }, { wch: 55 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Biblioteca');
    XLSX.writeFile(wb, 'plantilla_biblioteca_lider.xlsx');
  };

  const onImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportFileName(file.name);
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: 'array' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const aoa: any[][] = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
      if (!aoa.length) { alert('El archivo está vacío.'); return; }
      // Fila de encabezados: la primera con una celda tipo "Función" o "Tarea"
      let hdrIdx = aoa.findIndex(row => row.some(c => /funci[oó]n|tarea/i.test(String(c))));
      if (hdrIdx < 0) hdrIdx = 0;
      const headers = aoa[hdrIdx].map((c: any) => String(c).trim());
      const idxFuncion = headers.findIndex(h => /funci[oó]n/i.test(h));
      const idxTarea = headers.findIndex(h => /tarea/i.test(h));
      const idxDesc = headers.findIndex(h => /descrip/i.test(h));
      if (idxFuncion < 0) { alert('No encontré la columna "Función" en el archivo.'); e.target.value = ''; return; }
      const filas = aoa.slice(hdrIdx + 1)
        .map(row => ({
          funcion: String(row[idxFuncion] ?? '').trim(),
          tarea: idxTarea >= 0 ? String(row[idxTarea] ?? '').trim() : '',
          descripcion: idxDesc >= 0 ? String(row[idxDesc] ?? '').trim() : '',
        }))
        .filter(r => r.funcion || r.tarea);
      if (!filas.length) { alert('No encontré filas con datos.'); e.target.value = ''; return; }
      setImportParsed(filas);
    } catch (err: any) {
      alert('No pude leer el archivo. Asegurate de que sea un Excel (.xlsx). Detalle: ' + (err.message || err));
    }
    e.target.value = '';
  };

  // Resumen de lo que haría la importación
  const importPreview = (() => {
    const existentes = new Set(funciones.map(f => norm(f.name)));
    const nuevasFunc = new Set<string>();
    let tareasCount = 0;
    importParsed.forEach(r => {
      if (!r.funcion) return;
      const k = norm(r.funcion);
      if (!existentes.has(k)) nuevasFunc.add(k);
      if (r.tarea) tareasCount++;
    });
    return { nuevasFunciones: nuevasFunc.size, tareas: tareasCount, filas: importParsed.length };
  })();

  const aplicarImport = async () => {
    if (isReadOnly) return;
    setImportando(true);
    try {
      const nameToId: Record<string, string> = {};
      funciones.forEach(f => { nameToId[norm(f.name)] = f.id; });
      const nuevasF: Funcion[] = [];
      const nuevasT: Tarea[] = [];
      importParsed.forEach((r, i) => {
        const fname = r.funcion.trim();
        if (!fname) return;
        const key = norm(fname);
        let fid = nameToId[key];
        if (!fid) {
          fid = `${Date.now()}f${i}${Math.random().toString(36).slice(2, 6)}`;
          nameToId[key] = fid;
          nuevasF.push({ id: fid, role, name: fname, orden: funciones.length + nuevasF.length });
        }
        const title = r.tarea.trim();
        if (title) {
          nuevasT.push({ id: `${Date.now()}t${i}${Math.random().toString(36).slice(2, 6)}`, funcion_id: fid, role, title, description: r.descripcion.trim() || null, orden: nuevasT.length });
        }
      });
      if (nuevasF.length) {
        const { error } = await supabase.from('lider_funciones').insert(nuevasF);
        if (error) throw error;
      }
      if (nuevasT.length) {
        const { error } = await supabase.from('lider_tareas').insert(nuevasT);
        if (error) throw error;
      }
      setFunciones(p => [...p, ...nuevasF]);
      setTareas(p => [...p, ...nuevasT]);
      setImportParsed([]); setImportFileName('');
      alert(`Importación lista:\n· ${nuevasF.length} función(es) nueva(s)\n· ${nuevasT.length} tarea(s) agregada(s)`);
    } catch (e: any) {
      alert('Error al importar: ' + (e.message || e));
    }
    setImportando(false);
  };

  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="space-y-5">
      {/* Encabezado */}
      <div className="bg-bg-sidebar border border-border-dim rounded-lg p-5">
        <div className="flex items-center gap-3">
          <div className="bg-brand-500/10 p-2.5 rounded-lg"><Layers className="text-brand-500" size={20} /></div>
          <div>
            <h3 className="text-sm font-black uppercase tracking-widest text-text-main">Biblioteca de Funciones y Tareas</h3>
            <p className="text-[9px] text-text-dim uppercase font-bold tracking-widest mt-0.5">
              {roleLabel ? `${roleLabel} · ` : ''}Definí las funciones, sus tareas y cómo se hacen. Después se asignan a los días.
            </p>
          </div>
        </div>
      </div>

      {/* Tipos de check-list (categorías) — editables y se pueden agregar más */}
      <div className="bg-bg-sidebar border border-border-dim rounded-lg p-4 space-y-3">
        <div className="flex items-center gap-2 flex-wrap">
          <Tag size={15} className="text-violet-500" />
          <h3 className="text-[11px] font-black uppercase tracking-widest text-text-main">Tipos de check-list</h3>
          <span className="text-[8px] font-bold uppercase text-text-dim tracking-wide">(Apertura, Limpieza, Cierre… · el aviso dispara mail al líder al completarse)</span>
        </div>

        {/* Alta de tipo */}
        {!isReadOnly && (
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={nuevaCat}
              onChange={e => setNuevaCat(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') agregarCategoria(); }}
              placeholder="Nuevo tipo de check-list (ej. Recepción de mercadería)"
              className="flex-1 min-w-[220px] bg-bg-accent border border-border-dim rounded px-3 py-2 text-[11px] font-bold text-text-main outline-none focus:border-brand-500"
            />
            <button onClick={agregarCategoria} disabled={!nuevaCat.trim()}
              className="flex items-center gap-1.5 bg-brand-500 hover:bg-brand-600 text-white px-4 py-2 rounded text-[9px] font-black uppercase tracking-widest transition-all disabled:opacity-40">
              <Plus size={13} /> Agregar tipo
            </button>
          </div>
        )}

        {/* Listado de tipos */}
        <div className="space-y-1.5">
          {categorias.length === 0 && (
            <p className="text-[9px] font-bold uppercase text-text-dim opacity-60 py-1">No hay tipos cargados.</p>
          )}
          {categorias.map(c => (
            <div key={c.id} className={cn("flex items-center gap-2 bg-bg-card border rounded px-3 py-2",
              c.active ? "border-border-dim" : "border-border-dim/50 opacity-60")}>
              {editCat?.id === c.id ? (
                <>
                  <input
                    type="text"
                    value={editCat.name}
                    onChange={e => setEditCat({ ...editCat, name: e.target.value })}
                    onKeyDown={e => { if (e.key === 'Enter') guardarNombreCategoria(); if (e.key === 'Escape') setEditCat(null); }}
                    autoFocus
                    className="flex-1 bg-bg-accent border border-brand-500 rounded px-2 py-1 text-[11px] font-black uppercase text-text-main outline-none"
                  />
                  <button onClick={guardarNombreCategoria} className="text-emerald-500 hover:text-emerald-400"><Save size={14} /></button>
                  <button onClick={() => setEditCat(null)} className="text-text-dim hover:text-text-main"><X size={14} /></button>
                </>
              ) : (
                <>
                  <span className="text-violet-500 shrink-0">●</span>
                  <span className="flex-1 text-[11px] font-black uppercase text-text-main truncate">
                    Check-List de {c.name}
                    {!c.active && <span className="ml-2 text-[8px] text-text-dim">(inactivo)</span>}
                  </span>
                  {/* Avisa por mail */}
                  {!isReadOnly && (
                    <button type="button" onClick={() => toggleAvisaCategoria(c)} className="flex items-center gap-1.5 shrink-0" title="Avisar al líder por mail al completar este check-list">
                      <Bell size={11} className={c.notify_on_complete ? "text-emerald-600" : "text-text-dim"} />
                      <span className={cn("text-[8px] font-black uppercase", c.notify_on_complete ? "text-emerald-600" : "text-text-dim")}>
                        {c.notify_on_complete ? 'Avisa' : 'No avisa'}
                      </span>
                      <span className={cn("relative inline-flex h-4 w-7 items-center rounded-full transition-colors", c.notify_on_complete ? "bg-emerald-500" : "bg-border-dim")}>
                        <span className={cn("inline-block h-3 w-3 transform rounded-full bg-white transition-transform", c.notify_on_complete ? "translate-x-3.5" : "translate-x-0.5")} />
                      </span>
                    </button>
                  )}
                  {!isReadOnly && (
                    <div className="flex items-center gap-2 shrink-0 ml-1 pl-2 border-l border-border-dim">
                      <button onClick={() => setEditCat({ id: c.id, name: c.name })} className="text-text-dim hover:text-brand-500" title="Renombrar"><Edit2 size={13} /></button>
                      <button onClick={() => toggleActivaCategoria(c)} className="text-text-dim hover:text-amber-500 text-[8px] font-black uppercase" title={c.active ? 'Desactivar' : 'Activar'}>
                        {c.active ? 'ON' : 'OFF'}
                      </button>
                      <button onClick={() => borrarCategoria(c)} className="text-text-dim hover:text-red-500" title="Eliminar"><Trash2 size={13} /></button>
                    </div>
                  )}
                </>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Repositorio de preguntas (tareas) por tipo de check-list */}
      <div className="bg-bg-sidebar border border-border-dim rounded-lg p-4 space-y-3">
        <div className="flex items-center gap-2 flex-wrap">
          <ListChecks size={15} className="text-sky-500" />
          <h3 className="text-[11px] font-black uppercase tracking-widest text-text-main">Preguntas de check-list</h3>
          <span className="text-[8px] font-bold uppercase text-text-dim tracking-wide">(banco de preguntas por tipo · se eligen al armar el check-list, no se escriben a mano)</span>
        </div>

        {/* Alta de pregunta */}
        {!isReadOnly && (
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={nuevaPregCat}
              onChange={e => setNuevaPregCat(e.target.value)}
              className="bg-bg-accent border border-border-dim rounded px-2 py-2 text-[11px] font-black uppercase text-text-main outline-none focus:border-brand-500 min-w-[150px]">
              <option value="">{categorias[0] ? `Tipo (${categorias[0].name})` : 'Tipo'}</option>
              {categorias.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
            </select>
            <input
              type="text"
              value={nuevaPregunta}
              onChange={e => setNuevaPregunta(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') agregarPregunta(); }}
              placeholder="Nueva pregunta (ej. ¿Las heladeras están a temperatura?)"
              className="flex-1 min-w-[240px] bg-bg-accent border border-border-dim rounded px-3 py-2 text-[11px] font-bold text-text-main outline-none focus:border-brand-500"
            />
            <button onClick={agregarPregunta} disabled={!nuevaPregunta.trim()}
              className="flex items-center gap-1.5 bg-sky-600 hover:bg-sky-500 text-white px-4 py-2 rounded text-[9px] font-black uppercase tracking-widest transition-all disabled:opacity-40">
              <Plus size={13} /> Agregar pregunta
            </button>
          </div>
        )}

        {/* Listado de preguntas agrupadas por tipo */}
        <div className="space-y-3">
          {preguntas.length === 0 && (
            <p className="text-[9px] font-bold uppercase text-text-dim opacity-60 py-1">No hay preguntas cargadas todavía.</p>
          )}
          {Array.from(new Set(preguntas.map(p => p.categoria))).sort().map(cat => {
            const items = preguntas.filter(p => p.categoria === cat).sort((a, b) => a.orden - b.orden);
            return (
              <div key={cat} className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className="text-[9px] font-black uppercase tracking-widest text-sky-500">{cat}</span>
                  <span className="text-[8px] font-bold text-text-dim">({items.length})</span>
                </div>
                {items.map(p => (
                  <div key={p.id} className="flex items-center gap-2 bg-bg-card border border-border-dim rounded px-3 py-1.5">
                    {editPreg?.id === p.id ? (
                      <>
                        <select
                          value={editPreg.categoria}
                          onChange={e => setEditPreg({ ...editPreg, categoria: e.target.value })}
                          title="Tipo de check-list"
                          className="shrink-0 bg-bg-accent border border-brand-500 rounded px-2 py-1 text-[10px] font-black uppercase text-text-main outline-none cursor-pointer"
                        >
                          {[...(categorias.some(c => c.name === editPreg.categoria) ? [] : [editPreg.categoria]), ...categorias.map(c => c.name)]
                            .map(name => <option key={name} value={name}>{name}</option>)}
                        </select>
                        <input
                          type="text"
                          value={editPreg.task}
                          onChange={e => setEditPreg({ ...editPreg, task: e.target.value })}
                          onKeyDown={e => { if (e.key === 'Enter') guardarPregunta(); if (e.key === 'Escape') setEditPreg(null); }}
                          autoFocus
                          className="flex-1 bg-bg-accent border border-brand-500 rounded px-2 py-1 text-[11px] font-bold text-text-main outline-none"
                        />
                        <button onClick={guardarPregunta} className="text-emerald-500 hover:text-emerald-400"><Save size={14} /></button>
                        <button onClick={() => setEditPreg(null)} className="text-text-dim hover:text-text-main"><X size={14} /></button>
                      </>
                    ) : (
                      <>
                        <span className="flex-1 text-[11px] font-bold text-text-main">{p.task}</span>
                        {!isReadOnly && (
                          <div className="flex items-center gap-2 shrink-0">
                            <button onClick={() => setEditPreg({ id: p.id, task: p.task, categoria: p.categoria })} className="text-text-dim hover:text-brand-500" title="Editar"><Edit2 size={13} /></button>
                            <button onClick={() => borrarPregunta(p)} className="text-text-dim hover:text-red-500" title="Eliminar"><Trash2 size={13} /></button>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      </div>

      {/* Alta de función + importar / plantilla */}
      {!isReadOnly && (
        <div className="bg-bg-sidebar border border-border-dim rounded-lg p-4 space-y-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex-1 min-w-[200px]">
              <label className="text-[9px] font-black uppercase text-text-dim tracking-widest block mb-1">Nueva función (inherente al rol)</label>
              <input
                type="text"
                value={nuevaFuncion}
                onChange={e => setNuevaFuncion(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') agregarFuncion(); }}
                placeholder="Ej: Controlar los indicadores de los encargados"
                className="w-full bg-bg-accent border border-border-dim rounded px-3 py-2 text-[11px] font-bold text-text-main outline-none focus:border-brand-500"
              />
            </div>
            <button onClick={agregarFuncion} disabled={!nuevaFuncion.trim()}
              className="flex items-center gap-1.5 bg-brand-500 hover:bg-brand-600 text-white px-4 py-2 rounded text-[9px] font-black uppercase tracking-widest transition-all disabled:opacity-40">
              <Plus size={13} /> Agregar función
            </button>
          </div>

          {/* Plantilla + importar */}
          <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-border-dim/40">
            <span className="text-[8px] font-black uppercase text-text-dim tracking-widest">Carga masiva:</span>
            <button onClick={descargarPlantilla}
              className="flex items-center gap-1.5 bg-bg-card border border-border-dim px-3 py-1.5 rounded text-[9px] font-black uppercase tracking-widest text-text-dim hover:text-text-main transition-all"
              title="Descargar una planilla modelo (Función, Tarea, Descripción) para llenar y subir">
              <Download size={12} /> Plantilla modelo
            </button>
            <label className="flex items-center gap-1.5 bg-brand-500/10 text-brand-500 border border-brand-500/40 px-3 py-1.5 rounded text-[9px] font-black uppercase tracking-widest cursor-pointer hover:bg-brand-500/20 transition-all">
              <Upload size={12} /> Importar funciones
              <input type="file" accept=".xlsx,.xls,.csv" onChange={onImportFile} className="hidden" />
            </label>
            {importFileName && <span className="text-[9px] font-mono text-text-dim">{importFileName}</span>}
          </div>

          {/* Vista previa de la importación */}
          {importParsed.length > 0 && (
            <div className="bg-bg-accent/30 border border-brand-500/30 rounded-lg px-4 py-3 space-y-2">
              <div className="flex flex-wrap gap-2 text-[9px] font-black uppercase tracking-widest">
                <span className="px-2 py-1 rounded bg-brand-500/10 text-brand-500 border border-brand-500/30">{importPreview.nuevasFunciones} funciones nuevas</span>
                <span className="px-2 py-1 rounded bg-emerald-500/10 text-emerald-500 border border-emerald-500/30">{importPreview.tareas} tareas</span>
                <span className="px-2 py-1 rounded bg-bg-card text-text-dim border border-border-dim">{importPreview.filas} filas leídas</span>
              </div>
              <p className="text-[8px] font-bold uppercase text-text-dim tracking-wide flex items-center gap-1">
                <AlertTriangle size={10} className="text-amber-500" /> Las tareas se agregan a la función indicada. Si la función ya existe, se le suman las tareas nuevas.
              </p>
              <div className="flex justify-end gap-2">
                <button onClick={() => { setImportParsed([]); setImportFileName(''); }}
                  className="px-3 py-1.5 rounded text-[9px] font-black uppercase tracking-widest text-text-dim border border-border-dim hover:text-text-main">Cancelar</button>
                <button onClick={aplicarImport} disabled={importando}
                  className="flex items-center gap-1.5 bg-brand-500 text-white px-4 py-1.5 rounded text-[9px] font-black uppercase tracking-widest hover:bg-brand-600 transition-all disabled:opacity-50">
                  {importando ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />} Aplicar importación
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Listado de funciones y tareas */}
      {loading ? (
        <div className="py-10 flex flex-col items-center gap-2 text-text-dim">
          <Loader2 size={26} className="animate-spin text-brand-500" />
          <p className="text-[10px] font-bold uppercase tracking-widest">Cargando biblioteca…</p>
        </div>
      ) : funciones.length === 0 ? (
        <p className="text-center text-[10px] font-bold uppercase text-text-dim py-10">
          Todavía no hay funciones cargadas. Empezá agregando una arriba.
        </p>
      ) : (
        <div className="space-y-4">
          {funciones.map(f => {
            const tareasFuncion = tareas.filter(t => t.funcion_id === f.id);
            return (
              <div key={f.id} className="bg-bg-sidebar border border-border-dim rounded-lg overflow-hidden">
                {/* Cabecera de la función */}
                <div className="flex items-center justify-between gap-2 px-4 py-3 bg-bg-accent/40 border-b border-border-dim">
                  {editFuncion?.id === f.id ? (
                    <div className="flex-1 flex items-center gap-2">
                      <input
                        type="text"
                        value={editFuncion.name}
                        onChange={e => setEditFuncion({ ...editFuncion, name: e.target.value })}
                        onKeyDown={e => { if (e.key === 'Enter') guardarNombreFuncion(); if (e.key === 'Escape') setEditFuncion(null); }}
                        autoFocus
                        className="flex-1 bg-bg-card border border-brand-500 rounded px-2 py-1 text-[11px] font-black uppercase text-text-main outline-none"
                      />
                      <button onClick={guardarNombreFuncion} className="text-emerald-500 hover:text-emerald-400"><Save size={14} /></button>
                      <button onClick={() => setEditFuncion(null)} className="text-text-dim hover:text-text-main"><X size={14} /></button>
                    </div>
                  ) : (
                    <>
                      <div className="flex items-center gap-2 flex-1 min-w-0">
                        <ListChecks size={14} className="text-brand-500 shrink-0" />
                        <span className="text-[11px] font-black uppercase text-text-main truncate">{f.name}</span>
                        <span className="text-[8px] font-black uppercase text-text-dim bg-bg-card border border-border-dim rounded px-1.5 py-0.5 shrink-0">{tareasFuncion.length} tareas</span>
                      </div>
                      {!isReadOnly && (
                        <div className="flex items-center gap-2 shrink-0">
                          <button onClick={() => setEditFuncion({ id: f.id, name: f.name })} className="text-text-dim hover:text-brand-500" title="Renombrar función"><Edit2 size={13} /></button>
                          <button onClick={() => borrarFuncion(f.id)} className="text-text-dim hover:text-red-500" title="Eliminar función"><Trash2 size={13} /></button>
                        </div>
                      )}
                    </>
                  )}
                </div>

                {/* Tareas de la función */}
                <div className="p-3 space-y-2">
                  {tareasFuncion.length === 0 && (
                    <p className="text-[9px] font-bold uppercase text-text-dim opacity-60 text-center py-2">Sin tareas en esta función</p>
                  )}
                  {tareasFuncion.map(t => (
                    <div key={t.id} className="bg-bg-card border border-border-dim/60 rounded px-3 py-2">
                      {editTarea?.id === t.id ? (
                        <div className="space-y-2">
                          <input
                            type="text"
                            value={editTarea.title}
                            onChange={e => setEditTarea({ ...editTarea, title: e.target.value })}
                            placeholder="Tarea (ej. Revisar que el encargado de BN haya cargado indicadores)"
                            className="w-full bg-bg-accent border border-brand-500/60 rounded px-2 py-1.5 text-[11px] font-bold text-text-main outline-none"
                          />
                          <textarea
                            value={editTarea.description}
                            onChange={e => setEditTarea({ ...editTarea, description: e.target.value })}
                            placeholder="Descripción / cómo se hace (ej. Ingresar a la app y verificar horas, decomisos, ventas…)"
                            rows={2}
                            className="w-full bg-bg-accent border border-border-dim rounded px-2 py-1.5 text-[10px] text-text-main outline-none focus:border-brand-500 resize-y"
                          />
                          <div className="flex justify-end gap-2">
                            <button onClick={() => setEditTarea(null)} className="px-3 py-1 rounded text-[9px] font-black uppercase text-text-dim border border-border-dim hover:text-text-main">Cancelar</button>
                            <button onClick={guardarTarea} className="flex items-center gap-1.5 bg-brand-500 text-white px-3 py-1 rounded text-[9px] font-black uppercase hover:bg-brand-600"><Save size={12} /> Guardar</button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-start gap-2">
                          <div className="flex-1 min-w-0">
                            <p className="text-[11px] font-bold uppercase text-text-main">{t.title}</p>
                            {t.description && (
                              <p className="text-[9px] text-text-dim mt-0.5 flex items-start gap-1"><FileText size={10} className="mt-0.5 shrink-0 opacity-60" /> {t.description}</p>
                            )}
                          </div>
                          {!isReadOnly && (
                            <div className="flex items-center gap-2 shrink-0">
                              <button onClick={() => setEditTarea({ id: t.id, title: t.title, description: t.description || '' })} className="text-text-dim hover:text-brand-500"><Edit2 size={12} /></button>
                              <button onClick={() => borrarTarea(t.id)} className="text-text-dim hover:text-red-500"><Trash2 size={12} /></button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  ))}

                  {/* Alta de tarea dentro de la función */}
                  {!isReadOnly && (
                    addTareaFor === f.id ? (
                      <div className="bg-bg-accent/40 border border-brand-500/30 rounded px-3 py-2 space-y-2">
                        <input
                          type="text"
                          value={nuevoTitulo}
                          onChange={e => setNuevoTitulo(e.target.value)}
                          autoFocus
                          placeholder="Tarea (ej. Revisar que el encargado de BN haya cargado indicadores)"
                          className="w-full bg-bg-card border border-brand-500/60 rounded px-2 py-1.5 text-[11px] font-bold text-text-main outline-none"
                        />
                        <textarea
                          value={nuevaDesc}
                          onChange={e => setNuevaDesc(e.target.value)}
                          placeholder="Descripción / cómo se hace (opcional)"
                          rows={2}
                          className="w-full bg-bg-card border border-border-dim rounded px-2 py-1.5 text-[10px] text-text-main outline-none focus:border-brand-500 resize-y"
                        />
                        <div className="flex justify-end gap-2">
                          <button onClick={() => { setAddTareaFor(null); setNuevoTitulo(''); setNuevaDesc(''); }} className="px-3 py-1 rounded text-[9px] font-black uppercase text-text-dim border border-border-dim hover:text-text-main">Cancelar</button>
                          <button onClick={() => agregarTarea(f.id)} disabled={!nuevoTitulo.trim()} className="flex items-center gap-1.5 bg-brand-500 text-white px-3 py-1 rounded text-[9px] font-black uppercase hover:bg-brand-600 disabled:opacity-40"><Plus size={12} /> Agregar</button>
                        </div>
                      </div>
                    ) : (
                      <button onClick={() => { setAddTareaFor(f.id); setNuevoTitulo(''); setNuevaDesc(''); }}
                        className="w-full flex items-center justify-center gap-1.5 border border-dashed border-border-dim rounded px-3 py-2 text-[9px] font-black uppercase tracking-widest text-text-dim hover:text-brand-500 hover:border-brand-500/50 transition-all">
                        <Plus size={12} /> Agregar tarea a esta función
                      </button>
                    )
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </motion.div>
  );
}
