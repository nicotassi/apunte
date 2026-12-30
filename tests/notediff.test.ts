import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baseTitle, conflictTitle, normBody, resolveDivergence, sameContent } from '../src/lib/notediff.ts';
import { runCloudSync, type CloudIO, type CloudRemote, type CloudRow, type CloudState, type PushRow } from '../src/lib/cloudsync.ts';
import type { Folder, Note } from '../src/lib/types.ts';

const mk = (id: string, title: string, body: string, updatedAt = 1000, o: Partial<Note> = {}): Note => ({ id, title, body, folderId: null, tags: [], pinned: false, trashed: false, createdAt: 1, updatedAt, ...o });

test('las diferencias mínimas no son conflicto', () => {
  assert.equal(normBody('a\r\nb\r\n\n'), 'a\nb');
  assert.ok(sameContent(mk('a', 'T', 'hola\n'), mk('a', 'T ', 'hola')));
  assert.ok(sameContent(mk('a', 'T', 'x\r\ny'), mk('a', 'T', 'x\ny\n\n')));
  assert.ok(!sameContent(mk('a', 'T', 'hola'), mk('a', 'T', 'chau')));
});

test('resolveDivergence: mismo texto → gana la más reciente; versión vieja → gana la completa; textos distintos → conflicto', () => {
  assert.equal(resolveDivergence(mk('a', 'T', 'hola\n', 5), mk('a', 'T', 'hola', 3)), 'local');
  assert.equal(resolveDivergence(mk('a', 'T', 'hola', 3, { favorite: false }), mk('a', 'T', 'hola', 5, { favorite: true })), 'remote');
  assert.equal(resolveDivergence(mk('a', 'T', 'hola mundo', 5), mk('a', 'T', 'hola', 3)), 'local', 'el servidor tiene una versión vieja de lo mismo');
  assert.equal(resolveDivergence(mk('a', 'T', 'hola', 3), mk('a', 'T', 'hola mundo', 5)), 'remote');
  assert.equal(resolveDivergence(mk('a', 'T', 'hola A', 5), mk('a', 'T', 'hola B', 6)), 'conflict', 'dos ediciones distintas: se guardan las dos');
  assert.equal(resolveDivergence(mk('a', 'T', 'texto largo', 3), mk('a', 'T', '', 9)), 'conflict', 'si alguien vació la nota después, no se pisa en silencio');
});

test('el título de una copia de conflicto no se apila', () => {
  assert.equal(conflictTitle('Nota'), 'Nota (conflicto)');
  assert.equal(conflictTitle('Nota (conflicto)'), 'Nota (conflicto)');
  assert.equal(conflictTitle('Nota (conflicto) (conflicto) (conflicto)'), 'Nota (conflicto)');
  assert.equal(conflictTitle(''), 'Sin título (conflicto)');
  assert.equal(baseTitle('Fer (conflicto) (conflicto)'), 'Fer');
});

class Server implements CloudRemote {
  rows = new Map<string, CloudRow>(); rev = 0;
  async pull(since: number) { return [...this.rows.values()].filter((r) => r.rev > since).sort((a, b) => a.rev - b.rev); }
  async push(rows: PushRow[]) {
    const ok: { id: string; rev: number }[] = []; const conflicts: string[] = [];
    for (const r of rows) {
      const cur = this.rows.get(r.id);
      if ((r.base_rev === null && cur) || (r.base_rev !== null && (!cur || cur.rev !== r.base_rev))) { conflicts.push(r.id); continue; }
      const { base_rev: _b, ...rest } = r; this.rows.set(r.id, { ...rest, rev: ++this.rev }); ok.push({ id: r.id, rev: this.rev });
    }
    return { ok, conflicts };
  }
  async listImages() { return []; } async uploadImage() {} async downloadImage() { return new Uint8Array(); }
}
class Device implements CloudIO {
  m = new Map<string, Note>(); st: CloudState = { uid: '', rows: {}, lastRev: 0, lastAt: 0 };
  notes() { return [...this.m.values()]; } folders(): Folder[] { return []; } state() { return this.st; }
  async apply(p: { upsert: Note[]; remove: string[]; newFolders: Folder[]; state: CloudState }) { for (const n of p.upsert) this.m.set(n.id, n); for (const i of p.remove) this.m.delete(i); this.st = p.state; }
  async imageNames() { return []; } async getImage() { return null; } async putImage() {}
}

test('se corta la señal justo DESPUÉS de subir (la app no llega a anotarlo): al seguir escribiendo no se crea una copia de tu propia nota', async () => {
  const s = new Server(); const d = new Device();
  d.m.set('aaaaaaaaaa', mk('aaaaaaaaaa', 'Mi nota', 'primera parte', 1000));
  await runCloudSync(s, d, 'u1');
  // edita y sube, pero la app se cierra antes de guardar el estado de sincronización (el servidor sí lo recibió)
  d.m.set('aaaaaaaaaa', mk('aaaaaaaaaa', 'Mi nota', 'primera parte y segunda parte', 2000));
  const antes = JSON.parse(JSON.stringify(d.st)) as CloudState;
  await runCloudSync(s, d, 'u1');
  d.st = antes; // se pierde lo anotado
  // sigue escribiendo
  d.m.set('aaaaaaaaaa', mk('aaaaaaaaaa', 'Mi nota', 'primera parte y segunda parte y tercera', 3000));
  const r = await runCloudSync(s, d, 'u1');
  assert.equal(r.conflicts, 0, 'no debe haber conflicto con la versión anterior de la misma nota');
  assert.deepEqual(d.notes().map((n) => n.title), ['Mi nota']);
  assert.equal(s.rows.get('aaaaaaaaaa')!.body, 'primera parte y segunda parte y tercera');
});

test('un conflicto REAL (dos ediciones distintas) sigue guardando las dos versiones, con un solo "(conflicto)"', async () => {
  const s = new Server(); const a = new Device(); const b = new Device();
  a.m.set('aaaaaaaaaa', mk('aaaaaaaaaa', 'Nota', 'base', 1000)); await runCloudSync(s, a, 'u1'); await runCloudSync(s, b, 'u1');
  a.m.set('aaaaaaaaaa', mk('aaaaaaaaaa', 'Nota', 'base y lo que agregué en A', 2000));
  b.m.set('aaaaaaaaaa', mk('aaaaaaaaaa', 'Nota', 'base pero B escribió otra cosa', 3000));
  await runCloudSync(s, a, 'u1'); const r = await runCloudSync(s, b, 'u1');
  assert.equal(r.conflicts, 1);
  assert.deepEqual(b.notes().map((n) => n.title).sort(), ['Nota', 'Nota (conflicto)']);
  // se sigue sincronizando y editando: no aparecen más copias
  for (let i = 0; i < 3; i++) { await runCloudSync(s, a, 'u1'); await runCloudSync(s, b, 'u1'); }
  assert.equal(a.notes().length, 2); assert.equal(b.notes().length, 2);
});

import { analyzeConflicts } from '../src/lib/conflicts.ts';
test('limpieza: las copias idénticas a la original (aunque difieran en un salto de línea) se pueden descartar; las distintas se dejan', () => {
  const notes = [
    mk('o1', 'Plan', 'texto del plan\n', 1000, { createdAt: 10 }),
    mk('c1', 'Plan (conflicto)', 'texto del plan', 1000, { createdAt: 20 }),
    mk('c2', 'Plan (conflicto) (conflicto)', 'texto del plan\n\n', 1000, { createdAt: 30 }),
    mk('o2', 'Fer', 'versión nueva', 1000, { createdAt: 10 }),
    mk('c3', 'Fer (conflicto)', 'versión vieja distinta', 1000, { createdAt: 20 }),
    // copias iguales entre sí y sin original: queda la más antigua
    mk('s1', 'Huérfana (conflicto)', 'x', 1000, { createdAt: 5 }),
    mk('s2', 'Huérfana (conflicto) (conflicto)', 'x\n', 1000, { createdAt: 6 }),
    mk('n1', 'Una nota normal', 'y'),
    mk('t1', 'Vieja (conflicto)', 'z', 1000, { trashed: true }),
  ];
  const r = analyzeConflicts(notes);
  assert.equal(r.total, 5, 'sin contar las que ya están en la papelera');
  assert.deepEqual(r.duplicates.map((n) => n.id).sort(), ['c1', 'c2', 's2']);
  assert.deepEqual(r.different.map((n) => n.id), ['c3']);
});
