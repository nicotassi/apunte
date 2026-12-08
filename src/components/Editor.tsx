import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { redo, undo } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { startCompletion } from '@codemirror/autocomplete';
import { useStore, updateNote, deleteForever, dropIfEmpty, newNote, renameLinks, setSettings } from '../lib/store';
import { closeOverlay, navigate, type Route } from '../lib/router';
import { backlinks, cleanTitle, findNote } from '../lib/wikilinks';
import { hasRichFormat, htmlToMarkdown } from '../lib/paste';
import { addImage } from '../lib/images';
import { exportPdf } from '../lib/pdf';
import { downloadNoteMd } from '../lib/io';
import { ago, normTag } from '../lib/util';
import { dictationSupported, formatDictation, startDictation } from '../lib/dictation';
import { Icon } from './Icons';
import { IconBtn, Sheet, SheetItem } from './ui';
import { LiveEditor } from './LiveEditor';
import { ColorPicker, FolderPicker } from './Pickers';
import { Toolbar, type ToolItem } from './Toolbar';

export function Editor({ id, route }: { id: string; route: Route }) {
  const note = useStore((s) => s.notes[id]);
  const folders = useStore((s) => s.folders);
  const allNotes = useStore((s) => s.notes);

  const [title, setTitle] = useState(note?.title ?? '');
  const [body, setBody] = useState(note?.body ?? '');
  const [sheet, setSheet] = useState<null | 'more' | 'folder' | 'color'>(null);
  const [tagText, setTagText] = useState('');
  const [toast, setToast] = useState('');
  const [listening, setListening] = useState(false);
  const [reading, setReading] = useState(false); // modo lectura: se ve la nota formateada y no se puede escribir
  const [interim, setInterim] = useState('');
  const stopDictation = useRef<(() => void) | null>(null);

  const viewRef = useRef<EditorView | null>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const dirty = useRef(false);
  const latest = useRef({ title, body });
  latest.current = { title, body };

  const readOnly = !!note?.trashed;
  const locked = readOnly || reading; // sin cursor, sin teclado y sin herramientas de edición

  const flush = useCallback(() => {
    if (!dirty.current) return;
    dirty.current = false;
    updateNote(id, { title: latest.current.title, body: latest.current.body });
  }, [id]);

  // Guarda con una pequeña pausa mientras se escribe, y al salir.
  useEffect(() => {
    if (!dirty.current) return;
    const t = setTimeout(flush, 300);
    return () => clearTimeout(t);
  }, [title, body, flush]);
  // Al salir de la nota, si le cambiaste el título, los [[enlaces]] de otras notas que apuntaban a ella se actualizan.
  const initialTitle = useRef(note?.title ?? '');
  useEffect(() => () => {
    stopDictation.current?.();
    flush();
    const now = useStore.getState().notes[id]?.title ?? '';
    if (initialTitle.current.trim() && now.trim() && now !== initialTitle.current) renameLinks(initialTitle.current, now, id);
    dropIfEmpty(id);
  }, [id, flush]);

  // Si la nota cambió desde afuera (sincronización) y no hay ediciones pendientes, se refleja.
  useEffect(() => {
    if (!note || dirty.current) return;
    if (note.title !== latest.current.title) setTitle(note.title);
    if (note.body !== latest.current.body) setBody(note.body);
  }, [note?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  // El título puede ser largo: la caja crece hacia abajo para que se vea completo.
  const fitTitle = useCallback(() => {
    const el = titleRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, []);
  useLayoutEffect(fitTitle, [title, fitTitle]);
  useEffect(() => {
    window.addEventListener('resize', fitTitle);
    void document.fonts?.ready.then(fitTitle);
    return () => window.removeEventListener('resize', fitTitle);
  }, [fitTitle]);

  const toggleReading = () => {
    if (!reading) {
      stopDictation.current?.();
      flush();
      setSheet(null);
      (document.activeElement as HTMLElement | null)?.blur(); // baja el teclado
      window.getSelection()?.removeAllRanges();
    }
    setReading(!reading);
  };

  const say = (m: string) => { setToast(m); setTimeout(() => setToast(''), 2200); };
  const close = () => { flush(); closeOverlay(route); };

  /** Abre la nota a la que apunta un [[enlace]]; si no existe, ofrece crearla. */
  const openLink = (target: string) => {
    flush();
    const hit = findNote(target, useStore.getState().notes);
    if (hit) { navigate({ view: route.view, arg: route.arg, note: hit.id }); return; }
    const title = cleanTitle(target);
    if (title && confirm(`No existe una nota llamada «${title}». ¿Crearla?`)) {
      const nid = newNote({ title, folderId: note?.folderId ?? null });
      navigate({ view: route.view, arg: route.arg, note: nid });
    }
  };

  const edit = (next: string) => {
    dirty.current = true;
    setBody(next);
  };

  /* ───── acciones de la barra (actúan sobre el editor en vivo) ───── */
  const wrap = (pre: string, post = pre, ph = 'texto') => {
    const v = viewRef.current;
    if (!v) return;
    const { from, to } = v.state.selection.main;
    const doc = v.state.doc;
    // si ya está envuelto, se quita el formato
    if (from > 0 && doc.sliceString(from - pre.length, from) === pre && doc.sliceString(to, to + post.length) === post && from !== to) {
      v.dispatch({ changes: [{ from: from - pre.length, to: from }, { from: to, to: to + post.length }], selection: { anchor: from - pre.length, head: to - pre.length } });
    } else {
      const chosen = doc.sliceString(from, to) || ph;
      v.dispatch({ changes: { from, to, insert: pre + chosen + post }, selection: { anchor: from + pre.length, head: from + pre.length + chosen.length } });
    }
    v.focus();
  };
  const linePrefix = (prefix: string) => {
    const v = viewRef.current;
    if (!v) return;
    const { from, to } = v.state.selection.main;
    const a = v.state.doc.lineAt(from).number;
    const b = v.state.doc.lineAt(to).number;
    const ls = Array.from({ length: b - a + 1 }, (_, i) => v.state.doc.line(a + i));
    const has = ls.every((l) => l.text.startsWith(prefix));
    v.dispatch({
      changes: ls.map((l) => {
        if (has) return { from: l.from, to: l.from + prefix.length };
        const old = prefix.startsWith('#') ? (l.text.match(/^#{1,6} /)?.[0].length ?? 0) : 0;
        return { from: l.from, to: l.from + old, insert: prefix };
      }),
    });
    v.focus();
  };
  const insertText = (text: string) => {
    const v = viewRef.current;
    if (!v) return;
    v.dispatch(v.state.replaceSelection(text), { scrollIntoView: true });
    v.focus();
  };
  const toggleDictation = () => {
    if (listening) { stopDictation.current?.(); return; }
    if (!dictationSupported()) { say('Este navegador no tiene dictado. Usá el micrófono del teclado.'); return; }
    const v = viewRef.current;
    v?.focus();
    setListening(true);
    stopDictation.current = startDictation({
      onFinal: (t) => {
        const view = viewRef.current;
        if (!view) return;
        const pos = view.state.selection.main.from;
        const out = formatDictation(t, view.state.sliceDoc(Math.max(0, pos - 3), pos));
        if (out) view.dispatch(view.state.replaceSelection(out), { scrollIntoView: true, userEvent: 'input.type' });
      },
      onInterim: setInterim,
      onEnd: () => { setListening(false); setInterim(''); stopDictation.current = null; },
      onError: say,
    });
  };
  const insertTable = () => {
    const v = viewRef.current;
    if (!v) return;
    const { from, to } = v.state.selection.main;
    const l = v.state.doc.lineAt(from);
    const lead = l.text.trim() ? '\n\n' : '';
    const tpl = '| Columna 1 | Columna 2 |\n| --- | --- |\n|  |  |\n';
    v.dispatch({ changes: { from, to, insert: lead + tpl }, selection: { anchor: from + lead.length + 2, head: from + lead.length + 11 } });
    v.focus();
  };
  const addImages = async (files: File[]) => {
    try {
      let out = '';
      for (const f of files) out += `\n![](assets/${await addImage(f)})\n`;
      insertText(out);
    } catch {
      say('No pude cargar la imagen');
    }
  };
  const pasteFromClipboard = async () => {
    try {
      const items = await navigator.clipboard.read();
      for (const it of items) {
        const img = it.types.find((t) => t.startsWith('image/'));
        if (img) { await addImages([new File([await it.getType(img)], 'pegada', { type: img })]); return; }
        if (it.types.includes('text/html')) {
          const html = await (await it.getType('text/html')).text();
          if (hasRichFormat(html)) { insertText(htmlToMarkdown(html)); return; }
        }
        if (it.types.includes('text/plain')) { insertText(await (await it.getType('text/plain')).text()); return; }
      }
    } catch {
      try { insertText(await navigator.clipboard.readText()); } catch { say('Mantené apretado en el texto y elegí "Pegar"'); }
    }
  };

  /* ───── tags y carpeta ───── */
  const knownTags = useMemo(() => [...new Set(Object.values(allNotes).flatMap((n) => n.tags))].sort(), [allNotes]);
  const addTag = (raw: string) => {
    const t = normTag(raw);
    if (t && note && !note.tags.includes(t)) updateNote(id, { tags: [...note.tags, t] });
    setTagText('');
  };

  const mentions = useMemo(() => (note ? backlinks({ ...note, title }, allNotes) : []), [note, title, allNotes]);

  const toolbarOrder = useStore((s) => s.settings.toolbar);
  const withView = (f: (v: EditorView) => void) => () => { const v = viewRef.current; if (v) f(v); };
  const toolItems: ToolItem[] = [
    { id: 'undo', icon: 'undo', label: 'Deshacer', onClick: withView((v) => { undo(v); v.focus(); }) },
    { id: 'redo', icon: 'redo', label: 'Rehacer', onClick: withView((v) => { redo(v); v.focus(); }) },
    { id: 'mic', icon: 'mic', label: listening ? 'Parar dictado' : 'Dictar por voz', onClick: toggleDictation, className: listening ? 'rec' : '' },
    { id: 'bold', icon: 'bold', label: 'Negrita', onClick: () => wrap('**') },
    { id: 'italic', icon: 'italic', label: 'Cursiva', onClick: () => wrap('*') },
    { id: 'heading', icon: 'heading', label: 'Título', onClick: () => linePrefix('## ') },
    { id: 'list', icon: 'list', label: 'Lista', onClick: () => linePrefix('- ') },
    { id: 'tasks', icon: 'check', label: 'Lista de tareas', onClick: () => linePrefix('- [ ] ') },
    { id: 'quote', icon: 'quote', label: 'Cita', onClick: () => linePrefix('> ') },
    { id: 'code', icon: 'code', label: 'Código', onClick: () => wrap('`') },
    {
      id: 'link', icon: 'link', label: 'Enlace',
      onClick: withView((v) => {
        const { from, to } = v.state.selection.main;
        const t = v.state.sliceDoc(from, to) || 'texto';
        v.dispatch({ changes: { from, to, insert: `[${t}](https://)` }, selection: { anchor: from + t.length + 3, head: from + t.length + 11 } });
        v.focus();
      }),
    },
    { id: 'notelink', icon: 'notelink', label: 'Enlace a otra nota', onClick: withView((v) => { insertText('[['); startCompletion(v); }) },
    { id: 'table', icon: 'table', label: 'Insertar tabla', onClick: insertTable },
    { id: 'image', icon: 'image', label: 'Insertar imagen', onClick: () => fileRef.current?.click() },
    { id: 'paste', icon: 'clipboard', label: 'Pegar con formato', onClick: () => void pasteFromClipboard() },
  ];

  if (!note) return null;
  const folder = note.folderId ? folders[note.folderId] : null;
  const words = body.trim() ? body.trim().split(/\s+/).length : 0;

  const doPdf = async () => {
    flush();
    setSheet(null);
    await exportPdf([{ ...note, title, body }], title || 'Nota');
  };
  const trash = () => {
    flush();
    updateNote(id, { trashed: true });
    close();
  };

  return (
    <div className={`editor-wrap${note.color ? ` c-${note.color}` : ''}`}>
      <div className={`editor${reading ? ' reading' : ''}`}>
        <header className="ed-head">
          <IconBtn icon="back" label="Volver" onClick={close} />
          <div className="grow" />
          {!readOnly && <IconBtn icon={reading ? 'edit' : 'book'} label={reading ? 'Volver a editar' : 'Modo lectura'} active={reading} onClick={toggleReading} />}
          {!readOnly && <IconBtn icon="palette" label="Color de la nota" active={!!note.color} onClick={() => setSheet('color')} />}
          {!readOnly && <IconBtn icon="star" label={note.favorite ? 'Quitar de favoritas' : 'Agregar a favoritas'} active={!!note.favorite} onClick={() => updateNote(id, { favorite: !note.favorite })} />}
          {!readOnly && <IconBtn icon="pin" label={note.pinned ? 'Desfijar' : 'Fijar'} active={note.pinned} onClick={() => updateNote(id, { pinned: !note.pinned })} />}
          <IconBtn icon="more" label="Más opciones" onClick={() => setSheet('more')} />
        </header>

        {readOnly && (
          <div className="banner">
            <span>Esta nota está en la papelera.</span>
            <button className="btn small" onClick={() => { updateNote(id, { trashed: false }); }} type="button">Restaurar</button>
            <button className="btn small danger" onClick={() => { if (confirm('¿Eliminar para siempre?')) { closeOverlay(route); setTimeout(() => deleteForever(id), 50); } }} type="button">Eliminar</button>
          </div>
        )}

        <div className="ed-scroll">
          <textarea
            ref={titleRef}
            className="ed-title"
            rows={1}
            placeholder="Título"
            value={title}
            readOnly={locked}
            onChange={(e) => { dirty.current = true; setTitle(e.target.value.replace(/\n/g, ' ')); }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); viewRef.current?.focus(); } }}
          />

          <div className="ed-meta">
            <button className="chip btn folder" onClick={() => !locked && setSheet('folder')} type="button">
              <Icon name="folder" size={12} />{folder ? folder.name : 'Sin carpeta'}
            </button>
            {note.tags.map((t) => (
              <span className="chip" key={t}>
                #{t}
                {!locked && <button className="chip-x" onClick={() => updateNote(id, { tags: note.tags.filter((x) => x !== t) })} aria-label={`Quitar ${t}`} type="button">×</button>}
              </span>
            ))}
            {!locked && (
              <input
                className="tag-input"
                placeholder="+ tag"
                value={tagText}
                list="known-tags"
                onChange={(e) => { const v = e.target.value; if (/[,\s]$/.test(v)) addTag(v); else setTagText(v); }}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addTag(tagText); } else if (e.key === 'Backspace' && !tagText && note.tags.length) updateNote(id, { tags: note.tags.slice(0, -1) }); }}
                onBlur={() => tagText && addTag(tagText)}
              />
            )}
            <datalist id="known-tags">{knownTags.filter((t) => !note.tags.includes(t)).map((t) => <option key={t} value={t} />)}</datalist>
          </div>

          <LiveEditor
            value={body}
            readOnly={locked}
            autoFocus={!note.body && !note.title}
            onChange={edit}
            onPasteImages={(f) => void addImages(f)}
            onReady={(v) => { viewRef.current = v; }}
            noteId={id}
            onOpenLink={openLink}
          />

          {mentions.length > 0 && (
            <div className="backlinks">
              <div className="backlinks-label">Mencionada en</div>
              {mentions.map((n) => (
                <button key={n.id} className="chip btn" onClick={() => { flush(); navigate({ view: route.view, arg: route.arg, note: n.id }); }} type="button"><Icon name="notelink" size={12} />{n.title || 'Sin título'}</button>
              ))}
            </div>
          )}

          <div className="ed-foot muted tiny">
            {words} {words === 1 ? 'palabra' : 'palabras'} · editada {ago(note.updatedAt)}
          </div>
        </div>

        {!locked && (
          <Toolbar items={toolItems} order={toolbarOrder} onReorder={(ids) => setSettings({ toolbar: ids })} />
        )}
        <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ''; if (f.length) void addImages(f); }} />
        {listening && <div className="listening"><span className="rec-dot" />{interim || 'Escuchando… hablá'}</div>}
        {toast && <div className="toast">{toast}</div>}
      </div>

      {sheet === 'more' && (
        <Sheet title="Opciones" onClose={() => setSheet(null)}>
          {!readOnly && <SheetItem icon="folder" label="Mover a carpeta" onClick={() => setSheet('folder')} />}
          <SheetItem icon="pdf" label="Exportar a PDF" onClick={() => void doPdf()} />
          <SheetItem icon="download" label="Descargar como .md" onClick={() => { flush(); downloadNoteMd({ ...note, title, body }); setSheet(null); }} />
          <SheetItem icon="copy" label="Copiar Markdown" onClick={() => { void navigator.clipboard?.writeText(body).then(() => say('Copiado')); setSheet(null); }} />
          {!readOnly && <SheetItem icon="trash" label="Mover a la papelera" danger onClick={trash} />}
        </Sheet>
      )}
      {sheet === 'color' && <ColorPicker title="Color de la nota" current={note.color} onPick={(c) => { updateNote(id, { color: c }); setSheet(null); }} onClose={() => setSheet(null)} />}
      {sheet === 'folder' && <FolderPicker current={note.folderId} onPick={(f) => { updateNote(id, { folderId: f }); setSheet(null); }} onClose={() => setSheet(null)} />}
    </div>
  );
}
