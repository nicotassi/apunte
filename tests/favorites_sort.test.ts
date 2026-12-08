import { test } from 'node:test';
import assert from 'node:assert/strict';
import { naturalDir, sortNotes } from '../src/lib/sort.ts';
import { parseNote, serializeNote } from '../src/lib/frontmatter.ts';
import { runCloudSync, type CloudIO, type CloudRemote, type CloudRow, type CloudState, type PushRow } from '../src/lib/cloudsync.ts';
import type { Folder, Note } from '../src/lib/types.ts';

const mk = (id: string, title: string, o: Partial<Note> = {}): Note => ({ id, title, body: '', folderId: null, tags: [], pinned: false, trashed: false, createdAt: 1000, updatedAt: 1000, ...o });
const ids = (l: Note[]) => l.map((n) => n.id).join('');

test('orden: por modificación (nuevas primero), por creación y alfabético, en los dos sentidos', () => {
  const notes = [
    mk('a', 'Charlie', { createdAt: 100, updatedAt: 900 }),
    mk('b', 'alfa', { createdAt: 300, updatedAt: 200 }),
    mk('c', 'Bravo', { createdAt: 200, updatedAt: 500 }),
  ];
  assert.equal(ids(sortNotes(notes, { by: 'modified', dir: 'desc' })), 'acb');
  assert.equal(ids(sortNotes(notes, { by: 'modified', dir: 'asc' })), 'bca');
  assert.equal(ids(sortNotes(notes, { by: 'created', dir: 'desc' })), 'bca');
  assert.equal(ids(sortNotes(notes, { by: 'created', dir: 'asc' })), 'acb');
  assert.equal(ids(sortNotes(notes, { by: 'title', dir: 'asc' })), 'bca', 'A→Z sin distinguir mayúsculas: alfa, Bravo, Charlie');
  assert.equal(ids(sortNotes(notes, { by: 'title', dir: 'desc' })), 'acb');
  assert.equal(naturalDir('title'), 'asc'); assert.equal(naturalDir('modified'), 'desc'); assert.equal(naturalDir('created'), 'desc');
});

test('orden alfabético: acentos, números en orden natural, sin título usa el texto, y las vacías al final', () => {
  const notes = [
    mk('1', 'Nota 10'), mk('2', 'Nota 2'), mk('3', 'Árbol'), mk('4', 'Zorro'),
    mk('5', '', { body: '# Beta primera línea' }), mk('6', ''),
    mk('7', 'Xavier'),
  ];
  assert.equal(ids(sortNotes(notes, { by: 'title', dir: 'asc' })), '3521746', 'Árbol, Beta…, Nota 2, Nota 10, Xavier, Zorro; la vacía al final');
  // la vacía queda al final también al invertir
  assert.equal(sortNotes(notes, { by: 'title', dir: 'desc' }).at(-1)!.id, '6');
  assert.equal(sortNotes(notes, { by: 'title', dir: 'asc' }).find((n) => n.id === '7') !== undefined, true, 'una nota que empieza con X no pierde la letra');
});

test('orden: no modifica la lista original y es estable con fechas iguales', () => {
  const notes = [mk('b', 'x'), mk('a', 'x')];
  const copy = [...notes];
  sortNotes(notes, { by: 'modified', dir: 'desc' });
  assert.deepEqual(notes, copy);
  assert.equal(ids(sortNotes(notes, { by: 'modified', dir: 'desc' })), 'ab');
});

test('favorita: se guarda y se lee de GitHub (encabezado del archivo)', () => {
  const n = mk('abcdefghij', 'Con estrella', { favorite: true, pinned: true, updatedAt: 5 });
  const txt = serializeNote(n, 'Trabajo');
  assert.match(txt, /favorite: true/);
  const p = parseNote(txt)!;
  assert.equal(p.favorite, true); assert.equal(p.pinned, true);
  assert.equal(parseNote(serializeNote(mk('abcdefghij', 'x'), null))!.favorite, false);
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

test('favorita: viaja a la cuenta, llega a otro dispositivo, y quitarla también se sincroniza', async () => {
  const s = new Server(); const a = new Device(); const b = new Device();
  a.m.set('aaaaaaaaaa', mk('aaaaaaaaaa', 'Importante', { favorite: true, folderId: null }));
  a.m.set('bbbbbbbbbb', mk('bbbbbbbbbb', 'Común'));
  await runCloudSync(s, a, 'u1'); await runCloudSync(s, b, 'u1');
  assert.equal(s.rows.get('aaaaaaaaaa')!.favorite, true); assert.equal(s.rows.get('bbbbbbbbbb')!.favorite, false);
  assert.equal(b.m.get('aaaaaaaaaa')!.favorite, true); assert.equal(!!b.m.get('bbbbbbbbbb')!.favorite, false);
  // en el segundo dispositivo la quitan de favoritas
  b.m.set('aaaaaaaaaa', { ...b.m.get('aaaaaaaaaa')!, favorite: false, updatedAt: 2000 });
  await runCloudSync(s, b, 'u1'); await runCloudSync(s, a, 'u1');
  assert.equal(!!a.m.get('aaaaaaaaaa')!.favorite, false);
});

test('modificación: marcar favorita, fijar o mover NO cambia la fecha de modificación; editar el texto sí', () => {
  // "a" se editó hace mucho pero se le puso la estrella hace un momento (updatedAt reciente); "b" se editó en el medio
  const notes = [mk('a', 'A', { editedAt: 100, updatedAt: 9000, favorite: true }), mk('b', 'B', { editedAt: 500, updatedAt: 500 }), mk('c', 'C', { updatedAt: 300 })];
  assert.equal(ids(sortNotes(notes, { by: 'modified', dir: 'desc' })), 'bca', 'una nota sin editedAt usa updatedAt; a queda última aunque se le agregó la estrella hace poco');
});

test('modificación: la fecha viaja a GitHub (encabezado) y a la cuenta', async () => {
  const n = mk('abcdefghij', 'x', { editedAt: 1700000000000, updatedAt: 1700000999000 });
  const p = parseNote(serializeNote(n, null))!;
  assert.equal(p.editedAt, 1700000000000); assert.equal(p.updatedAt, 1700000999000);
  assert.equal(parseNote(serializeNote(mk('abcdefghij', 'x', { updatedAt: 5000 }), null))!.editedAt, 5000, 'sin "edited" se usa "updated"');
  const s = new Server(); const a = new Device(); const b = new Device();
  a.m.set('aaaaaaaaaa', mk('aaaaaaaaaa', 'N', { editedAt: 111, updatedAt: 999 }));
  await runCloudSync(s, a, 'u1'); await runCloudSync(s, b, 'u1');
  assert.equal(s.rows.get('aaaaaaaaaa')!.edited_at, 111);
  assert.equal(b.m.get('aaaaaaaaaa')!.editedAt, 111, 'el otro dispositivo ve la misma fecha de modificación');
});
