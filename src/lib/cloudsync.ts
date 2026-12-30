import type { Folder, Note } from './types';
import { NOTE_COLORS, type NoteColor } from './types';
import { folderPath } from './folders';
import { nid } from './util';
import { conflictTitle, resolveDivergence, sameContent } from './notediff';
import { referencedImages } from './sync';
import { CLOUD } from './config';
import { getToken, useAccount } from './account';
import { OfflineError, SyncError } from './sync';

/** Una nota tal como se guarda en el servidor. */
export interface CloudRow {
  id: string; title: string; body: string; folder: string | null; tags: string[]; color: string | null;
  pinned: boolean; favorite?: boolean; trashed: boolean; deleted: boolean; created_at: number; updated_at: number; edited_at?: number | null; rev: number;
}
export type PushRow = Omit<CloudRow, 'rev'> & { base_rev: number | null };

export interface CloudRemote {
  pull(sinceRev: number): Promise<CloudRow[]>;
  push(rows: PushRow[]): Promise<{ ok: { id: string; rev: number }[]; conflicts: string[] }>;
  listImages(): Promise<string[]>;
  uploadImage(name: string, bytes: Uint8Array): Promise<void>;
  downloadImage(name: string): Promise<Uint8Array>;
}

/** Qué se sabe de cada nota en la última sincronización: su versión en el servidor y su fecha local. */
export interface CloudState {
  uid: string;
  rows: Record<string, { rev: number; updatedAt: number; deleted?: boolean }>;
  lastRev: number;
  lastAt: number;
}

export interface CloudIO {
  notes(): Note[];
  folders(): Folder[];
  state(): CloudState;
  apply(p: { upsert: Note[]; remove: string[]; newFolders: Folder[]; state: CloudState }): Promise<void>;
  imageNames(): Promise<string[]>;
  getImage(name: string): Promise<Uint8Array | null>;
  putImage(name: string, bytes: Uint8Array): Promise<void>;
}

export interface CloudResult { pulled: number; pushed: number; removed: number; conflicts: number }

const toNote = (r: CloudRow, folderId: string | null): Note => ({
  id: r.id, title: r.title, body: r.body, folderId, tags: r.tags ?? [], pinned: r.pinned, favorite: !!r.favorite, trashed: r.trashed,
  color: NOTE_COLORS.includes(r.color as NoteColor) ? (r.color as NoteColor) : null, createdAt: r.created_at, updatedAt: r.updated_at, editedAt: r.edited_at ?? r.updated_at,
});

export async function runCloudSync(remote: CloudRemote, io: CloudIO, uid: string, attempt = 0): Promise<CloudResult> {
  let state: CloudState = io.state();
  if (state.uid !== uid) state = { uid, rows: {}, lastRev: 0, lastAt: 0 }; // otra cuenta: se empieza de cero
  const rows: CloudState['rows'] = { ...state.rows };

  const pulledRows = await remote.pull(state.lastRev);
  const byId = new Map<string, CloudRow>();
  let maxRev = state.lastRev;
  for (const r of pulledRows) { byId.set(r.id, r); maxRev = Math.max(maxRev, r.rev); } // si una nota cambió varias veces, vale la última

  const localNotes = io.notes();
  const local = new Map(localNotes.map((n) => [n.id, n]));
  const snapshot = new Map(localNotes.map((n) => [n.id, n.updatedAt]));
  const folders = [...io.folders()];
  const newFolders: Folder[] = [];

  const ensureFolders = (path: string | null): string | null => {
    if (!path) return null;
    let parent: string | null = null;
    for (const name of path.split('/').map((x) => x.trim()).filter(Boolean)) {
      let f = folders.find((x) => x.name.toLowerCase() === name.toLowerCase() && (x.parentId ?? null) === parent);
      if (!f) { f = { id: nid(), name, parentId: parent, createdAt: Date.now() }; folders.push(f); newFolders.push(f); }
      parent = f.id;
    }
    return parent;
  };

  const upsert: Note[] = [];
  const remove: string[] = [];
  const pushes = new Map<string, { note: Note | null; base: number | null; tomb?: boolean }>();
  let pulled = 0;
  let conflicts = 0;
  const handled = new Set<string>(); // notas que cambiaron en el servidor y ya se resolvieron

  for (const [id, r] of byId) {
    const s = rows[id];
    const l = local.get(id);
    if (s && s.rev === r.rev) continue; // es lo que subimos nosotros mismos: no cuenta como cambio de afuera
    handled.add(id);
    if (r.deleted) {
      if (l) {
        if (s && l.updatedAt === s.updatedAt) { remove.push(id); rows[id] = { rev: r.rev, updatedAt: r.updated_at, deleted: true }; }
        else pushes.set(id, { note: l, base: r.rev }); // la editaron acá después de que la borraran: se conserva
      } else rows[id] = { rev: r.rev, updatedAt: r.updated_at, deleted: true };
      continue;
    }
    const rn = toNote(r, ensureFolders(r.folder));
    const take = () => { upsert.push(rn); rows[id] = { rev: r.rev, updatedAt: rn.updatedAt }; pulled++; };
    if (!l) { take(); continue; } // nueva (o borrada acá mientras se editaba en otro lado: gana la edición)
    const lChanged = !s || s.deleted || l.updatedAt !== s.updatedAt;
    if (!lChanged) { take(); continue; }
    if (sameContent(l, rn)) { rows[id] = { rev: r.rev, updatedAt: l.updatedAt }; continue; }
    // se editó en los dos lados
    const verdict = resolveDivergence(l, rn);
    if (verdict === 'local') { pushes.set(id, { note: l, base: r.rev }); continue; } // el servidor tiene una versión vieja (o solo difiere en algo menor)
    if (verdict === 'remote') { take(); continue; }
    // los textos son realmente distintos: se conservan las dos versiones
    conflicts++;
    const copyOf = (n: Note): Note => ({ ...n, id: nid(), title: conflictTitle(n.title), pinned: false, createdAt: Date.now(), updatedAt: Date.now() });
    if (l.updatedAt >= rn.updatedAt) {
      pushes.set(id, { note: l, base: r.rev });
      const c = copyOf(rn); upsert.push(c); pushes.set(c.id, { note: c, base: null });
    } else {
      take();
      const c = copyOf(l); upsert.push(c); pushes.set(c.id, { note: c, base: null });
    }
  }

  // Cambios hechos acá que el servidor todavía no tiene
  for (const l of localNotes) {
    if (handled.has(l.id) || pushes.has(l.id)) continue;
    const s = rows[l.id];
    if (!s || s.deleted || l.updatedAt !== s.updatedAt) pushes.set(l.id, { note: l, base: s ? s.rev : null });
  }
  // Notas borradas acá: se avisa al servidor (se vacía su contenido)
  for (const [id, s] of Object.entries(rows)) {
    if (!local.has(id) && !s.deleted && !handled.has(id)) pushes.set(id, { note: null, base: s.rev, tomb: true });
  }

  // Aplicar lo traído, salvo notas que se editaron mientras se sincronizaba
  const fresh = new Map(io.notes().map((n) => [n.id, n]));
  const safeUpsert = upsert.filter((n) => { const cur = fresh.get(n.id); if (!cur || !snapshot.has(n.id)) return true; if (cur.updatedAt === snapshot.get(n.id)) return true; delete rows[n.id]; return false; });
  const safeRemove = remove.filter((id) => fresh.get(id)?.updatedAt === snapshot.get(id));

  // Fotos: bajar las que faltan y se usan; subir las que el servidor no tiene
  const merged = new Map(fresh);
  for (const n of safeUpsert) merged.set(n.id, n);
  for (const id of safeRemove) merged.delete(id);
  const have = new Set(await io.imageNames());
  const there = new Set(await remote.listImages());
  for (const name of referencedImages([...merged.values()])) {
    if (have.has(name) || !there.has(name)) continue;
    try { await io.putImage(name, await remote.downloadImage(name)); have.add(name); } catch { /* se reintenta en la próxima */ }
  }
  for (const name of have) {
    if (there.has(name)) continue;
    const bytes = await io.getImage(name);
    if (bytes) { try { await remote.uploadImage(name, bytes); } catch (e) { if (e instanceof OfflineError) throw e; } }
  }

  // Subir notas, de a 100, con control de versiones
  const finalFolders = [...folders];
  const items = [...pushes.entries()].map(([id, p]) => {
    const note = p.note ? fresh.get(id) ?? p.note : null; // la versión más reciente (puede haberse editado durante la sincronización)
    const row: PushRow = note
      ? { id, title: note.title, body: note.body, folder: folderPath(note.folderId, finalFolders) || null, tags: note.tags, color: note.color ?? null, pinned: note.pinned, favorite: !!note.favorite, trashed: note.trashed, deleted: false, created_at: note.createdAt, updated_at: note.updatedAt, edited_at: note.editedAt ?? note.updatedAt, base_rev: p.base }
      : { id, title: '', body: '', folder: null, tags: [], color: null, pinned: false, favorite: false, trashed: false, deleted: true, created_at: 0, updated_at: Date.now(), edited_at: 0, base_rev: p.base };
    return { row, note };
  });
  let pushed = 0;
  let hadConflict = false;
  for (let i = 0; i < items.length; i += 100) {
    const chunk = items.slice(i, i + 100);
    const res = await remote.push(chunk.map((c) => c.row));
    for (const ok of res.ok) {
      const it = chunk.find((c) => c.row.id === ok.id)!;
      rows[ok.id] = it.note ? { rev: ok.rev, updatedAt: it.note.updatedAt } : { rev: ok.rev, updatedAt: it.row.updated_at, deleted: true };
      pushed++;
    }
    if (res.conflicts.length) hadConflict = true; // alguien cambió la nota mientras tanto: la próxima vuelta la trae
  }

  await io.apply({ upsert: safeUpsert, remove: safeRemove, newFolders, state: { uid, rows, lastRev: maxRev, lastAt: Date.now() } });
  if (hadConflict && attempt < 2) return runCloudSync(remote, io, uid, attempt + 1);
  return { pulled, pushed, removed: safeRemove.length, conflicts };
}

/* ───────── Conexión real con el servidor ───────── */

export class SupabaseRemote implements CloudRemote {
  constructor(private uid: string) {}

  private async req(path: string, init: RequestInit = {}, timeoutMs = 25_000): Promise<Response> {
    const token = await getToken();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(CLOUD.url + path, { ...init, signal: ctl.signal, headers: { apikey: CLOUD.key, Authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) } });
      if (r.status === 401) { useAccount.setState({ needsLogin: true }); throw new SyncError('La sesión venció. Volvé a iniciar sesión.'); }
      return r;
    } catch (e) {
      if (e instanceof SyncError) throw e;
      throw new OfflineError('Sin conexión con el servidor');
    } finally {
      clearTimeout(timer);
    }
  }

  private async ok<T>(r: Response, what: string): Promise<T> {
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      throw new SyncError(`${what}: ${d?.message || r.status}`);
    }
    return (await r.json()) as T;
  }

  async pull(since: number): Promise<CloudRow[]> {
    const out: CloudRow[] = [];
    let cursor = since;
    for (let guard = 0; guard < 400; guard++) {
      const r = await this.req(`/rest/v1/apunte_notes?select=id,title,body,folder,tags,color,pinned,favorite,trashed,deleted,created_at,updated_at,edited_at,rev&rev=gt.${cursor}&order=rev.asc&limit=500`);
      const page = await this.ok<CloudRow[]>(r, 'No se pudieron bajar las notas');
      out.push(...page);
      if (page.length < 500) break;
      cursor = page[page.length - 1].rev;
    }
    return out;
  }

  async push(rows: PushRow[]) {
    if (!rows.length) return { ok: [], conflicts: [] };
    const r = await this.req('/rest/v1/rpc/apunte_push', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ p_rows: rows }) }, 40_000);
    return this.ok<{ ok: { id: string; rev: number }[]; conflicts: string[] }>(r, 'No se pudieron subir las notas');
  }

  async listImages(): Promise<string[]> {
    const r = await this.req('/storage/v1/object/list/apunte-images', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefix: this.uid, limit: 1000, offset: 0 }) });
    return (await this.ok<{ name: string }[]>(r, 'No se pudo ver la lista de fotos')).map((o) => o.name);
  }

  async uploadImage(name: string, bytes: Uint8Array): Promise<void> {
    const type = /\.png$/i.test(name) ? 'image/png' : /\.gif$/i.test(name) ? 'image/gif' : /\.webp$/i.test(name) ? 'image/webp' : 'image/jpeg';
    const r = await this.req(`/storage/v1/object/apunte-images/${this.uid}/${name}`, { method: 'POST', headers: { 'Content-Type': type }, body: bytes as BodyInit }, 60_000);
    if (!r.ok && r.status !== 409) throw new SyncError('No se pudo subir una foto');
  }

  async downloadImage(name: string): Promise<Uint8Array> {
    const r = await this.req(`/storage/v1/object/authenticated/apunte-images/${this.uid}/${name}`, {}, 60_000);
    if (!r.ok) throw new SyncError('No se pudo bajar una foto');
    return new Uint8Array(await r.arrayBuffer());
  }
}
