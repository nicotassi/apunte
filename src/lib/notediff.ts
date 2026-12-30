import type { Note } from './types';

/** Texto sin las diferencias que no importan: saltos de línea de Windows (\r\n) y espacios o saltos al final. */
export const normBody = (s: string) => s.replace(/\r\n/g, '\n').replace(/\s+$/, '');

/** ¿Es la misma nota (para no avisar de un "conflicto" que no lo es)? Las diferencias mínimas de formato no cuentan. */
export const sameContent = (a: Note, b: Note) =>
  a.title.trim() === b.title.trim() && normBody(a.body) === normBody(b.body) && a.pinned === b.pinned && !!a.favorite === !!b.favorite &&
  a.trashed === b.trashed && a.folderId === b.folderId && a.tags.join(',') === b.tags.join(',') && (a.color ?? null) === (b.color ?? null);

/**
 * Cuando una nota cambió en los dos lados, ¿hace falta guardar las dos versiones?
 *  - Si el texto es el mismo (cambió solo algo menor, como un tag o la carpeta): gana la más reciente, sin copia.
 *  - Si un lado es una versión más vieja de lo mismo (el otro tiene todo lo suyo y más): gana el más completo, sin copia.
 *  - Solo si los dos textos son realmente distintos hay un conflicto y se conservan las dos versiones.
 */
export function resolveDivergence(local: Note, remote: Note): 'local' | 'remote' | 'conflict' {
  const a = normBody(local.body);
  const b = normBody(remote.body);
  if (a === b) return local.updatedAt >= remote.updatedAt ? 'local' : 'remote';
  if (a.startsWith(b) && local.updatedAt >= remote.updatedAt) return 'local';
  if (b.startsWith(a) && remote.updatedAt >= local.updatedAt) return 'remote';
  return 'conflict';
}

const SUFFIX = /(?:\s*\(conflicto\))+\s*$/;
/** El título sin los "(conflicto)" del final. */
export const baseTitle = (t: string) => t.replace(SUFFIX, '').trim();
/** Título de una copia de conflicto: un solo "(conflicto)", aunque la nota ya fuera una copia. */
export const conflictTitle = (t: string) => `${baseTitle(t) || 'Sin título'} (conflicto)`;
