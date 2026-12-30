import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseNote, serializeNote } from '../src/lib/frontmatter.ts';
import { runSync, type Change, type GitRemote, type Head, type SyncIO } from '../src/lib/sync.ts';
import { runCloudSync, type CloudIO, type CloudRemote, type CloudRow, type CloudState, type PushRow } from '../src/lib/cloudsync.ts';
import type { Folder, Note, SyncState } from '../src/lib/types.ts';

// ───────── "GitHub" simulado ─────────
const enc = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array) => createHash('sha1').update(b).digest('hex');
class FakeGit implements GitRemote {
  files = new Map<string, Uint8Array>(); blobs = new Map<string, Uint8Array>(); commits = 0;
  async head(): Promise<Head | null> { return this.commits ? { commit: 'c' + this.commits, tree: 't' + this.commits } : null; }
  async init() { this.files.set('.apunte/LEEME.md', enc('x')); this.commits++; }
  async tree() { return [...this.files].map(([path, b]) => { this.blobs.set(sha(b), b); return { path, sha: sha(b) }; }); }
  async blob(s: string) { return this.blobs.get(s)!; }
  async commit(_p: Head, changes: Change[]) { for (const c of changes) { if (c.remove) this.files.delete(c.path); else this.files.set(c.path, c.bytes ?? enc(c.text ?? '')); } this.commits++; return { commit: 'c' + this.commits, tree: 't' + this.commits }; }
}

// ───────── Servidor de la cuenta simulado ─────────
class FakeCloud implements CloudRemote {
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

/** Un teléfono con las DOS copias activas (GitHub y cuenta), como la app: primero la cuenta, después GitHub. */
class Phone implements SyncIO, CloudIO {
  m = new Map<string, Note>(); folderList: Folder[] = [];
  gst: SyncState = { files: {}, lastAt: 0 };
  cst: CloudState = { uid: '', rows: {}, lastRev: 0, lastAt: 0 };
  notes() { return [...this.m.values()]; } folders() { return this.folderList; }
  state(): SyncState & CloudState { return (this._cloud ? this.cst : this.gst) as SyncState & CloudState; }
  _cloud = false;
  async apply(p: { upsert: Note[]; remove: string[]; newFolders: Folder[]; state: SyncState | CloudState }) {
    for (const n of p.upsert) this.m.set(n.id, n); for (const id of p.remove) this.m.delete(id); this.folderList.push(...p.newFolders);
    if (this._cloud) this.cst = p.state as CloudState; else this.gst = p.state as SyncState;
  }
  async setState(s: SyncState) { this.gst = s; }
  async imageNames() { return []; } async getImage() { return null; } async putImage() {}
  async syncBoth(cloud: FakeCloud, git: FakeGit) {
    this._cloud = true; const c = await runCloudSync(cloud, this as unknown as CloudIO, 'u1');
    this._cloud = false; const g = await runSync(git, this);
    return { cloud: c, git: g };
  }
  add(id: string, title: string, body: string, at = 1000) { this.m.set(id, { id, title, body, folderId: null, tags: [], pinned: false, trashed: false, createdAt: at, updatedAt: at, editedAt: at }); }
  edit(id: string, body: string, at: number) { const n = this.m.get(id)!; this.m.set(id, { ...n, body, updatedAt: at, editedAt: at }); }
  titles() { return this.notes().map((n) => n.title).sort(); }
}

const NOTES: [string, string, string][] = [
  ['aaaaaaaaaa', 'Termina con salto', 'texto de la nota\n'],
  ['bbbbbbbbbb', 'Termina con dos saltos', 'otra nota\n\n'],
  ['cccccccccc', 'Sin salto al final', 'sin salto'],
  ['dddddddddd', 'Con CRLF', 'línea uno\r\nlínea dos\r\n'],
  ['eeeeeeeeee', 'Vacía de texto', ''],
];

test('GitHub no cambia el texto: lo que se guarda es exactamente lo que se lee', () => {
  for (const [id, title, body] of NOTES) {
    const n: Note = { id, title, body, folderId: null, tags: [], pinned: false, trashed: false, createdAt: 1, updatedAt: 2 };
    assert.equal(parseNote(serializeNote(n, null))!.body, body, `"${title}" cambió al pasar por GitHub`);
  }
});

test('un teléfono con GitHub + cuenta no se pelea consigo mismo (sin copias "(conflicto)")', async () => {
  const cloud = new FakeCloud(); const git = new FakeGit(); const a = new Phone(); const b = new Phone();
  for (const [id, t, body] of NOTES) a.add(id, t, body);
  await a.syncBoth(cloud, git);
  // un segundo dispositivo nuevo entra con las dos conexiones
  const r = await b.syncBoth(cloud, git);
  assert.equal(r.cloud.conflicts + r.git.conflicts, 0, 'el dispositivo nuevo no debe generar conflictos');
  assert.deepEqual(b.titles(), a.titles());
  // varias vueltas de edición en los dos dispositivos, alternando
  let t = 2000;
  for (let i = 0; i < 6; i++) {
    const [id, , body] = NOTES[i % 3];
    a.edit(id, body + ` edición ${i}\n`, (t += 100)); await a.syncBoth(cloud, git); await b.syncBoth(cloud, git);
    b.edit(NOTES[(i + 1) % 3][0], `otra edición ${i}\n`, (t += 100)); await b.syncBoth(cloud, git); await a.syncBoth(cloud, git);
  }
  await a.syncBoth(cloud, git); await b.syncBoth(cloud, git);
  assert.ok(!a.titles().some((x) => x.includes('conflicto')) && !b.titles().some((x) => x.includes('conflicto')), `aparecieron copias: ${a.titles().join(' | ')}`);
  assert.equal(a.notes().length, NOTES.length); assert.equal(b.notes().length, NOTES.length);
  for (const n of a.notes()) assert.equal(b.m.get(n.id)!.body, n.body, `"${n.title}" quedó distinta entre los dos dispositivos`);
});

test('un dispositivo que se reinicia (estado de sincronización vacío) no multiplica notas', async () => {
  const cloud = new FakeCloud(); const git = new FakeGit(); const a = new Phone();
  for (const [id, t, body] of NOTES) a.add(id, t, body);
  await a.syncBoth(cloud, git);
  // le pasa lo que le pasó a vos: se vuelve a iniciar sesión y el estado de la cuenta se pierde, con todas las notas ya en el teléfono
  for (let round = 0; round < 3; round++) { a.cst = { uid: '', rows: {}, lastRev: 0, lastAt: 0 }; a.gst = { files: {}, lastAt: 0 }; await a.syncBoth(cloud, git); }
  assert.equal(a.notes().length, NOTES.length, `se crearon copias: ${a.titles().join(' | ')}`);
});
