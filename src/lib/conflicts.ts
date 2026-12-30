import type { Note } from './types';
import { baseTitle, normBody } from './notediff';

const hasSuffix = (t: string) => baseTitle(t) !== t.trim();

export interface ConflictReport {
  /** Cuántas notas tienen "(conflicto)" en el título. */
  total: number;
  /** Copias idénticas a otra nota (salvo saltos de línea al final): se pueden mandar a la papelera sin perder nada. */
  duplicates: Note[];
  /** Copias con contenido distinto al de las demás: hay que revisarlas a mano. */
  different: Note[];
}

/**
 * Busca notas "(conflicto)" que en realidad son copias de otra nota con el mismo texto.
 * De un grupo de copias iguales sin la nota original se conserva la más antigua.
 */
export function analyzeConflicts(notes: Note[]): ConflictReport {
  const live = notes.filter((n) => !n.trashed);
  const copies = live.filter((n) => hasSuffix(n.title));
  const duplicates: Note[] = [];
  const different: Note[] = [];
  for (const c of copies) {
    const base = baseTitle(c.title);
    const body = normBody(c.body);
    const twins = live.filter((o) => o.id !== c.id && baseTitle(o.title) === base && normBody(o.body) === body);
    if (!twins.length) { different.push(c); continue; }
    if (twins.some((t) => !hasSuffix(t.title))) { duplicates.push(c); continue; } // existe la nota original idéntica
    // todas son copias iguales: se queda la más antigua
    const group = [c, ...twins].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    if (group[0].id !== c.id) duplicates.push(c);
  }
  return { total: copies.length, duplicates, different };
}
