import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCloudSync, type CloudIO, type CloudRemote, type CloudRow, type CloudState, type PushRow } from '../src/lib/cloudsync.ts';
import type { Folder, Note } from '../src/lib/types.ts';

// Servidor simulado: versiones (rev) globales, control de versiones al subir y notas borradas como "tombstones".
class FakeServer implements CloudRemote {
  rows = new Map<string, CloudRow>();
  images = new Map<string, Uint8Array>();
  rev = 0;
  failPushOnce = false;
  async pull(since: number) { return [...this.rows.values()].filter((r) => r.rev > since).sort((a, b) => a.rev - b.rev); }
  async push(rows: PushRow[]) {
    if (this.failPushOnce) { this.failPushOnce = false; throw new Error('se cortó la señal'); }
    const ok: { id: string; rev: number }[] = []; const conflicts: string[] = [];
    for (const r of rows) {
      const cur = this.rows.get(r.id);
      if ((r.base_rev === null && cur) || (r.base_rev !== null && (!cur || cur.rev !== r.base_rev))) { conflicts.push(r.id); continue; }
      const { base_rev: _b, ...rest } = r;
      const row: CloudRow = { ...rest, rev: ++this.rev };
      if (row.deleted) { row.title = ''; row.body = ''; }
      this.rows.set(r.id, row); ok.push({ id: r.id, rev: row.rev });
    }
    return { ok, conflicts };
  }
  async listImages() { return [...this.images.keys()]; }
  async uploadImage(n: string, b: Uint8Array) { this.images.set(n, b); }
  async downloadImage(n: string) { return this.images.get(n)!; }
  /** Edición hecha por otro dispositivo de la misma cuenta */
  remoteEdit(id: string, patch: Partial<CloudRow>) { const cur = this.rows.get(id)!; this.rows.set(id, { ...cur, ...patch, rev: ++this.rev }); }
  remoteNew(id: string, title: string, body: string, extra: Partial<CloudRow> = {}) { this.rows.set(id, { id, title, body, folder: null, tags: [], color: null, pinned: false, trashed: false, deleted: false, created_at: 1000, updated_at: 1000, rev: ++this.rev, ...extra }); }
}

class Device implements CloudIO {
  notesMap = new Map<string, Note>(); folderList: Folder[] = []; st: CloudState = { uid: '', rows: {}, lastRev: 0, lastAt: 0 }; images = new Map<string, Uint8Array>();
  notes() { return [...this.notesMap.values()]; } folders() { return this.folderList; } state() { return this.st; }
  async apply(p: { upsert: Note[]; remove: string[]; newFolders: Folder[]; state: CloudState }) { for (const n of p.upsert) this.notesMap.set(n.id, n); for (const id of p.remove) this.notesMap.delete(id); this.folderList.push(...p.newFolders); this.st = p.state; }
  async imageNames() { return [...this.images.keys()]; } async getImage(n: string) { return this.images.get(n) ?? null; } async putImage(n: string, b: Uint8Array) { this.images.set(n, b); }
  add(id: string, title: string, body: string, extra: Partial<Note> = {}, at = 1000) { this.notesMap.set(id, { id, title, body, folderId: null, tags: [], pinned: false, trashed: false, createdAt: at, updatedAt: at, ...extra }); }
  edit(id: string, patch: Partial<Note>, at: number) { this.notesMap.set(id, { ...this.notesMap.get(id)!, ...patch, updatedAt: at }); }
}
const UID = 'user-1';
const sync = (s: FakeServer, d: Device) => runCloudSync(s, d, d.st.uid && d.st.uid !== UID ? d.st.uid : UID);

test('cuenta nueva: las notas locales (de antes de crear la cuenta) se suben', async () => {
  const s = new FakeServer(); const a = new Device();
  a.add('aaaaaaaaaa', 'Una', 'x'); a.add('bbbbbbbbbb', 'Dos', 'y');
  const r = await sync(s, a);
  assert.equal(r.pushed, 2); assert.equal(s.rows.size, 2);
  const r2 = await sync(s, a); // segunda vez: no hay nada que hacer (ni siquiera re-baja lo propio)
  assert.deepEqual([r2.pulled, r2.pushed], [0, 0]);
});

test('segundo dispositivo de la misma cuenta baja todo, con carpetas anidadas y color', async () => {
  const s = new FakeServer(); const a = new Device(); const b = new Device();
  a.folderList.push({ id: 'f1', name: 'Trabajo', parentId: null, createdAt: 1 }, { id: 'f2', name: 'Proyectos', parentId: 'f1', createdAt: 1 });
  a.add('aaaaaaaaaa', 'Plan', 'texto', { folderId: 'f2', color: 'azul', tags: ['x'], pinned: true });
  await sync(s, a);
  assert.equal(s.rows.get('aaaaaaaaaa')!.folder, 'Trabajo/Proyectos');
  await sync(s, b);
  const n = b.notesMap.get('aaaaaaaaaa')!;
  assert.deepEqual([n.color, n.pinned, n.tags], ['azul', true, ['x']]);
  const leaf = b.folderList.find((f) => f.id === n.folderId)!;
  assert.equal(leaf.name, 'Proyectos'); assert.equal(b.folderList.find((f) => f.id === leaf.parentId)?.name, 'Trabajo');
});

test('ediciones van y vienen; borrar en un lado borra en el otro', async () => {
  const s = new FakeServer(); const a = new Device(); const b = new Device();
  a.add('aaaaaaaaaa', 'Nota', 'v1'); await sync(s, a); await sync(s, b);
  a.edit('aaaaaaaaaa', { body: 'v2' }, 2000); await sync(s, a); await sync(s, b);
  assert.equal(b.notesMap.get('aaaaaaaaaa')!.body, 'v2');
  b.edit('aaaaaaaaaa', { body: 'v3' }, 3000); await sync(s, b); await sync(s, a);
  assert.equal(a.notesMap.get('aaaaaaaaaa')!.body, 'v3');
  a.notesMap.delete('aaaaaaaaaa'); await sync(s, a);
  assert.equal(s.rows.get('aaaaaaaaaa')!.deleted, true); assert.equal(s.rows.get('aaaaaaaaaa')!.body, '', 'el contenido se vacía en el servidor');
  const r = await sync(s, b); assert.equal(r.removed, 1); assert.equal(b.notesMap.size, 0);
});

test('SIN SEÑAL: lo escrito offline se mezcla con lo que cambió en otro dispositivo, sin perder nada', async () => {
  const s = new FakeServer(); const phone = new Device();
  phone.add('aaaaaaaaaa', 'Primera', 'texto uno', {}, 1000); phone.add('bbbbbbbbbb', 'Otra', 'otra', {}, 1000);
  await sync(s, phone);
  // el teléfono está sin señal: escribe una nota, edita Primera y borra Otra
  phone.add('cccccccccc', 'Escrita sin señal', 'la tomé en el subte', {}, 5000);
  phone.edit('aaaaaaaaaa', { body: 'texto uno [teléfono]' }, 5000);
  phone.notesMap.delete('bbbbbbbbbb');
  // mientras tanto la compu (misma cuenta) cambia la nube: edita Primera (más nueva) y crea una nota
  s.remoteEdit('aaaaaaaaaa', { body: 'texto uno [compu]', updated_at: 9000 });
  s.remoteNew('dddddddddd', 'Desde la compu', 'hecha en otro lado');
  // vuelve la señal
  const r = await sync(s, phone);
  const titles = phone.notes().map((n) => n.title).sort();
  assert.deepEqual(titles, ['Desde la compu', 'Escrita sin señal', 'Primera', 'Primera (conflicto)']);
  assert.equal(r.conflicts, 1);
  const bodies = phone.notes().map((n) => n.body);
  assert.ok(bodies.includes('texto uno [teléfono]') && bodies.includes('texto uno [compu]'), 'se conservaron las dos versiones');
  assert.ok(s.rows.get('cccccccccc') && !s.rows.get('cccccccccc')!.deleted, 'la nota escrita offline llegó a la nube');
  assert.equal(s.rows.get('bbbbbbbbbb')!.deleted, true, 'la nota borrada offline se borró en la nube');
  // y todo queda estable: otra vuelta sin cambios no hace nada
  const again = await sync(s, phone); assert.deepEqual([again.pulled, again.pushed, again.removed], [0, 0, 0]);
});

test('si otro dispositivo cambia la nota justo mientras se sube, se resuelve en la vuelta siguiente (no se pisa)', async () => {
  const s = new FakeServer(); const a = new Device();
  a.add('aaaaaaaaaa', 'Nota', 'base', {}, 1000); await sync(s, a);
  a.edit('aaaaaaaaaa', { body: 'desde A' }, 2000);
  // el servidor cambia la nota después de que A la leyó y antes de que suba
  const orig = s.pull.bind(s);
  let first = true;
  s.pull = async (since) => { const rows = await orig(since); if (first) { first = false; s.remoteEdit('aaaaaaaaaa', { body: 'desde la compu', updated_at: 3000 }); } return rows; };
  await sync(s, a);
  assert.ok(a.notes().some((n) => n.body === 'desde A') && a.notes().some((n) => n.body === 'desde la compu'), 'quedaron las dos versiones');
});

test('si se corta la señal al subir, no se pierde nada y la próxima vez se completa', async () => {
  const s = new FakeServer(); const a = new Device();
  a.add('aaaaaaaaaa', 'Nueva', 'x', {}, 2000);
  const before = JSON.stringify(a.notes());
  s.failPushOnce = true;
  await assert.rejects(sync(s, a));
  assert.equal(JSON.stringify(a.notes()), before); assert.equal(s.rows.size, 0);
  const r = await sync(s, a); assert.equal(r.pushed, 1);
});

test('fotos: se suben y el otro dispositivo baja solo las que usan sus notas', async () => {
  const s = new FakeServer(); const a = new Device(); const b = new Device();
  a.images.set('img1.jpg', new Uint8Array([1, 2, 3])); a.images.set('img2.jpg', new Uint8Array([4]));
  a.add('aaaaaaaaaa', 'Con foto', '![](assets/img1.jpg)');
  await sync(s, a); assert.equal(s.images.size, 2);
  await sync(s, b); assert.deepEqual([...b.images.keys()], ['img1.jpg']);
});

test('otra cuenta en el mismo teléfono: el estado se reinicia (no se mezclan cuentas)', async () => {
  const s = new FakeServer(); const a = new Device();
  a.add('aaaaaaaaaa', 'De la cuenta 1', 'x'); await runCloudSync(s, a, 'user-1');
  const s2 = new FakeServer();
  const r = await runCloudSync(s2, a, 'user-2');
  assert.equal(a.st.uid, 'user-2');
  assert.equal(r.pushed, 1, 'sin estado previo, lo que hay en el teléfono se trata como nuevo para la otra cuenta (la app lo evita borrando al cerrar sesión)');
});
