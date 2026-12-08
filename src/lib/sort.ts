import type { Note, Settings } from './types';

export type SortPref = Settings['sort'];
export type SortBy = SortPref['by'];

export const SORT_OPTIONS: { by: SortBy; label: string; hint: string }[] = [
  { by: 'modified', label: 'Fecha de modificación', hint: 'las que tocaste hace poco' },
  { by: 'created', label: 'Fecha de creación', hint: 'cuándo las escribiste' },
  { by: 'title', label: 'Orden alfabético', hint: 'por el título' },
];

/** Dirección natural de cada criterio: fechas, las más nuevas primero; títulos, de la A a la Z. */
/** La fecha de modificación que ve la persona: cuándo se editó el texto o el título (marcar favorita, fijar, mover o cambiar de color no cuenta). */
export const editedAt = (n: Note) => n.editedAt ?? n.updatedAt;

export const naturalDir = (by: SortBy): SortPref['dir'] => (by === 'title' ? 'asc' : 'desc');

export const dirLabels = (by: SortBy): { asc: string; desc: string } =>
  by === 'title' ? { asc: 'De la A a la Z', desc: 'De la Z a la A' } : { asc: 'Las más viejas primero', desc: 'Las más nuevas primero' };

const collator = new Intl.Collator('es', { sensitivity: 'base', numeric: true });

/** Lo que se muestra como "título" de una nota: su título, o si no tiene, la primera línea del texto. */
const label = (n: Note) => (n.title.trim() || (n.body.split('\n').find((l) => l.trim()) ?? '').replace(/^[#>\-*+\s]+/, '').replace(/^\[[ xX]\]\s*/, '').trim()).toLowerCase();

/** Ordena una lista de notas (sin tocar la original). Las que no tienen nada para comparar quedan al final. */
export function sortNotes(list: Note[], pref: SortPref): Note[] {
  const sign = pref.dir === 'asc' ? 1 : -1;
  return [...list].sort((a, b) => {
    let c = 0;
    if (pref.by === 'modified') c = editedAt(a) - editedAt(b);
    else if (pref.by === 'created') c = a.createdAt - b.createdAt;
    else {
      const la = label(a), lb = label(b);
      if (!la !== !lb) return la ? -1 : 1; // sin título ni texto: al final, siempre
      c = collator.compare(la, lb);
    }
    return c * sign || editedAt(b) - editedAt(a) || a.id.localeCompare(b.id);
  });
}
