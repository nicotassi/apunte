import { create } from 'zustand';
import * as db from './db';
import { DEFAULT_SETTINGS, type Folder, type Note, type Settings, type SyncState } from './types';
import { debounce, nid, normTag } from './util';
import { withDescendants } from './folders';
import { normTitle, renameLinksInBody } from './wikilinks';
import { GitHubRemote, OfflineError, parseRepo, runSync, SyncError, type SyncIO } from './sync';
import { getImageBytes, imageNames, putImageBytes } from './images';
import { AccountError, loadAdminFlag, signOut, useAccount, type Session } from './account';
import { runCloudSync, SupabaseRemote, type CloudIO, type CloudState } from './cloudsync';

const SETTINGS_KEY = 'apunte.settings';

function loadSettings(): Settings {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    return { ...DEFAULT_SETTINGS, ...raw, sync: { ...DEFAULT_SETTINGS.sync, ...(raw.sync || {}) } };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export type SyncStatus = 'off' | 'idle' | 'syncing' | 'ok' | 'error' | 'offline' | 'login';

interface State {
  ready: boolean;
  notes: Record<string, Note>;
  folders: Record<string, Folder>;
  settings: Settings;
  syncStatus: SyncStatus;
  syncMessage: string;
  syncAt: number;
}

export const useStore = create<State>(() => ({
  ready: false,
  notes: {},
  folders: {},
  settings: loadSettings(),
  syncStatus: 'off',
  syncMessage: '',
  syncAt: 0,
}));

const get = () => useStore.getState();
const set = useStore.setState;

/* ───────────── Persistencia ───────────── */

const timers = new Map<string, ReturnType<typeof setTimeout>>();
function persistNote(id: string) {
  clearTimeout(timers.get(id));
  timers.set(id, setTimeout(() => flushNote(id), 300));
}
function flushNote(id: string) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  const n = get().notes[id];
  if (n) void db.put('notes', n);
}
export function flushAll() {
  for (const id of [...timers.keys()]) flushNote(id);
}

let initPromise: Promise<void> | null = null;

/**
 * Arranque: lo primero es mostrar lo que hay guardado en el teléfono. Nada de esto espera a internet.
 * Recién después, como segundo paso y sin molestar, se sincroniza con GitHub.
 */
export function initStore(): Promise<void> {
  return (initPromise ??= (async () => {
    const [notes, folders, sync, cloud] = await Promise.all([db.getAll<Note>('notes'), db.getAll<Folder>('folders'), db.kvGet<SyncState>('sync'), db.kvGet<CloudState>('cloudsync')]);
    syncState = sync ?? { files: {}, lastAt: 0 };
    cloudState = cloud ?? EMPTY_CLOUD;
    set({
      ready: true,
      notes: Object.fromEntries(notes.map((n) => [n.id, n])),
      folders: Object.fromEntries(folders.map((f) => [f.id, f])),
      syncStatus: syncConfigured() ? (navigator.onLine ? 'idle' : 'offline') : 'off',
      syncMessage: syncConfigured() && !navigator.onLine ? 'Sin conexión: se sincroniza cuando vuelva' : '',
      syncAt: Math.max(syncState.lastAt, cloudState.lastAt),
    });
    window.addEventListener('pagehide', flushAll);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushAll();
      else if (autoSyncOn() && (Date.now() - get().syncAt > 60_000 || get().syncStatus === 'offline' || get().syncStatus === 'error')) void syncNow();
    });
    // Cuando vuelve internet (o se recupera la señal), se sincroniza solo.
    window.addEventListener('online', () => { if (autoSyncOn()) void syncNow(); });
    window.addEventListener('offline', () => { if (syncConfigured()) set({ syncStatus: 'offline', syncMessage: 'Sin conexión: se sincroniza cuando vuelva' }); });
    // Segundo paso: con la pantalla ya dibujada, se trae lo de la nube y se mezcla con lo local.
    if (autoSyncOn()) setTimeout(() => void syncNow(), 600);
    if (useAccount.getState().session) void loadAdminFlag();
  })());
}

/* ───────────── Ajustes ───────────── */

export function setSettings(patch: Partial<Settings>) {
  const s = { ...get().settings, ...patch };
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch { /* sin almacenamiento */ }
  set({ settings: s, syncStatus: syncConfigured() || githubConfigured(s) ? (get().syncStatus === 'off' ? 'idle' : get().syncStatus) : 'off' });
}

/* ───────────── Notas ───────────── */

export function newNote(init: Partial<Note> = {}): string {
  const now = Date.now();
  const n: Note = { id: nid(), title: '', body: '', folderId: null, tags: [], pinned: false, trashed: false, createdAt: now, updatedAt: now, editedAt: now, ...init };
  set({ notes: { ...get().notes, [n.id]: n } });
  persistNote(n.id);
  return n.id;
}

export function updateNote(id: string, patch: Partial<Pick<Note, 'title' | 'body' | 'folderId' | 'tags' | 'pinned' | 'favorite' | 'trashed' | 'color'>>) {
  const cur = get().notes[id];
  if (!cur) return;
  const now = Date.now();
  const next: Note = { ...cur, ...patch, updatedAt: now };
  // La "fecha de modificación" solo avanza si cambió el título o el texto; el resto (favorita, fijar, color, carpeta…) la deja como estaba.
  const content = (patch.title !== undefined && patch.title !== cur.title) || (patch.body !== undefined && patch.body !== cur.body);
  next.editedAt = content ? now : cur.editedAt ?? cur.updatedAt;
  if (patch.tags) next.tags = [...new Set(patch.tags.map(normTag).filter(Boolean))];
  set({ notes: { ...get().notes, [id]: next } });
  persistNote(id);
  scheduleSync();
}

/** Copias de varias notas (mismo contenido, carpeta, tags y color). Devuelve los ids nuevos. */
export function duplicateNotes(ids: string[]): string[] {
  const out: string[] = [];
  for (const id of ids) {
    const n = get().notes[id];
    if (!n) continue;
    out.push(newNote({ title: n.title ? `${n.title} (copia)` : '', body: n.body, folderId: n.folderId, tags: [...n.tags], color: n.color ?? null, favorite: !!n.favorite }));
  }
  scheduleSync();
  return out;
}

/** Si se le cambia el título a una nota, los [[enlaces]] que apuntaban a ella en otras notas se actualizan. */
export function renameLinks(oldTitle: string, newTitle: string, exceptId: string) {
  const o = normTitle(oldTitle);
  if (!o || !normTitle(newTitle) || o === normTitle(newTitle)) return;
  const all = Object.values(get().notes);
  // si otra nota sigue con el título viejo, esos enlaces siguen siendo válidos
  if (all.some((n) => n.id !== exceptId && !n.trashed && normTitle(n.title) === o)) return;
  for (const n of all) {
    if (n.id === exceptId || n.trashed) continue;
    const body = renameLinksInBody(n.body, oldTitle, newTitle);
    if (body !== n.body) updateNote(n.id, { body });
  }
}

export function deleteForever(id: string) {
  const { [id]: _gone, ...rest } = get().notes;
  set({ notes: rest });
  clearTimeout(timers.get(id));
  timers.delete(id);
  void db.del('notes', id);
  scheduleSync();
}

export function emptyTrash() {
  for (const n of Object.values(get().notes)) if (n.trashed) deleteForever(n.id);
}

/** Una nota recién creada y abandonada vacía no se guarda. */
export function dropIfEmpty(id: string) {
  const n = get().notes[id];
  if (n && !n.title.trim() && !n.body.trim()) {
    const { [id]: _gone, ...rest } = get().notes;
    set({ notes: rest });
    clearTimeout(timers.get(id));
    timers.delete(id);
    void db.del('notes', id);
  }
}

/* ───────────── Carpetas (se pueden anidar) ───────────── */

const cleanName = (n: string) => n.replace(/[\\/]+/g, '-').trim();

export function addFolder(name: string, parentId: string | null = null): string | null {
  const nm = cleanName(name);
  if (!nm) return null;
  const dup = Object.values(get().folders).find((f) => f.name.toLowerCase() === nm.toLowerCase() && (f.parentId ?? null) === parentId);
  if (dup) return dup.id;
  const f: Folder = { id: nid(), name: nm, parentId, createdAt: Date.now() };
  set({ folders: { ...get().folders, [f.id]: f } });
  void db.put('folders', f);
  return f.id;
}

/** La ruta de GitHub de cada nota incluye los nombres de sus carpetas: si una carpeta cambia, sus notas se resincronizan. */
function touchNotesUnder(folderId: string) {
  const ids = withDescendants(folderId, get().folders);
  for (const n of Object.values(get().notes)) if (n.folderId && ids.has(n.folderId)) updateNote(n.id, {});
}

export function renameFolder(id: string, name: string) {
  const f = get().folders[id];
  const nm = cleanName(name);
  if (!f || !nm || nm === f.name) return;
  const nf = { ...f, name: nm };
  set({ folders: { ...get().folders, [id]: nf } });
  void db.put('folders', nf);
  touchNotesUnder(id);
}

/** Mueve una carpeta adentro de otra (o a la raíz con null). No se puede mover adentro de sí misma. */
export function moveFolder(id: string, parentId: string | null): boolean {
  const f = get().folders[id];
  if (!f || (f.parentId ?? null) === parentId) return false;
  if (parentId && withDescendants(id, get().folders).has(parentId)) return false;
  const nf = { ...f, parentId };
  set({ folders: { ...get().folders, [id]: nf } });
  void db.put('folders', nf);
  touchNotesUnder(id);
  return true;
}

/** Al borrar una carpeta, sus notas y subcarpetas suben un nivel (no se pierde nada). */
export function deleteFolder(id: string) {
  const f = get().folders[id];
  if (!f) return;
  const up = f.parentId ?? null;
  const folders = { ...get().folders };
  for (const c of Object.values(folders)) {
    if (c.parentId === id) { folders[c.id] = { ...c, parentId: up }; void db.put('folders', folders[c.id]); }
  }
  const affected = new Set(withDescendants(id, get().folders));
  for (const n of Object.values(get().notes)) {
    if (n.folderId && affected.has(n.folderId)) updateNote(n.id, n.folderId === id ? { folderId: up } : {});
  }
  delete folders[id];
  set({ folders });
  void db.del('folders', id);
}

/* ───────────── Sincronización con GitHub ───────────── */

let syncState: SyncState = { files: {}, lastAt: 0 };
const EMPTY_CLOUD: CloudState = { uid: '', rows: {}, lastRev: 0, lastAt: 0 };
let cloudState: CloudState = EMPTY_CLOUD;
let syncing = false;
let again = false;

/** ¿Está conectada la copia en GitHub? */
export function githubConfigured(s: Settings = get().settings): boolean {
  return !!parseRepo(s.sync.repo) && !!s.sync.token.trim();
}
/** ¿Hay una cuenta con sesión iniciada? */
export const cloudOn = () => !!useAccount.getState().session;
/** ¿Se sincroniza con algo (la cuenta, GitHub o ambos)? */
export const syncConfigured = () => cloudOn() || githubConfigured();
const autoSyncOn = () => cloudOn() || (githubConfigured() && get().settings.sync.auto);

const scheduleSync = debounce(() => {
  if (autoSyncOn() && navigator.onLine) void syncNow();
}, 4000);

let retryTimer: ReturnType<typeof setTimeout> | undefined;

/** Acceso de la sincronización a las notas, carpetas e imágenes de este teléfono. */
function localIO() {
  return {
    notes: () => Object.values(get().notes),
    folders: () => Object.values(get().folders),
    imageNames,
    getImage: getImageBytes,
    putImage: putImageBytes,
  };
}
async function applyLocal(upsert: Note[], remove: string[], newFolders: Folder[]) {
  const notes = { ...get().notes };
  const folders = { ...get().folders };
  for (const f of newFolders) { folders[f.id] = f; await db.put('folders', f); }
  for (const n of upsert) { notes[n.id] = n; await db.put('notes', n); }
  for (const id of remove) { delete notes[id]; await db.del('notes', id); }
  set({ notes, folders });
}

type Outcome = { kind: 'ok'; msg: string } | { kind: 'offline' } | { kind: 'login'; msg: string } | { kind: 'error'; msg: string };
const describe = (r: { pushed: number; pulled: number; removed: number; conflicts: number }) =>
  [r.pushed && `${r.pushed} subida(s)`, r.pulled && `${r.pulled} bajada(s)`, r.removed && `${r.removed} borrada(s)`, r.conflicts && `${r.conflicts} conflicto(s)`].filter(Boolean).join(', ');
function classify(e: unknown): Outcome {
  if (e instanceof OfflineError) return { kind: 'offline' };
  if (e instanceof AccountError) return { kind: 'login', msg: e.message };
  if (e instanceof SyncError) return { kind: e.message.includes('Volvé a iniciar sesión') ? 'login' : 'error', msg: e.message };
  return { kind: 'error', msg: `Error al sincronizar: ${(e as Error).message}` };
}

async function syncCloud(): Promise<Outcome> {
  const session = useAccount.getState().session;
  if (!session) return { kind: 'ok', msg: '' };
  const io: CloudIO = {
    ...localIO(),
    state: () => cloudState,
    apply: async ({ upsert, remove, newFolders, state }) => {
      await applyLocal(upsert, remove, newFolders);
      cloudState = state;
      await db.kvSet('cloudsync', state);
    },
  };
  try {
    const r = await runCloudSync(new SupabaseRemote(session.user.id), io, session.user.id);
    return { kind: 'ok', msg: describe(r) };
  } catch (e) {
    return classify(e);
  }
}

async function syncGithub(): Promise<Outcome> {
  const { sync } = get().settings;
  const io: SyncIO = {
    ...localIO(),
    state: () => syncState,
    setState: async (s) => { syncState = s; await db.kvSet('sync', s); },
    apply: async ({ upsert, remove, newFolders, state }) => {
      await applyLocal(upsert, remove, newFolders);
      syncState = state;
      await db.kvSet('sync', state);
    },
  };
  try {
    const r = await runSync(new GitHubRemote(parseRepo(sync.repo), sync.token.trim(), sync.branch.trim()), io);
    return { kind: 'ok', msg: describe(r) };
  } catch (e) {
    return classify(e);
  }
}

/** Sincroniza con la cuenta y/o con GitHub, según lo que esté conectado. Nunca se queda esperando para siempre. */
export async function syncNow(): Promise<void> {
  if (!syncConfigured()) return;
  clearTimeout(retryTimer);
  if (!navigator.onLine) { set({ syncStatus: 'offline', syncMessage: 'Sin conexión: se sincroniza cuando vuelva' }); return; }
  if (syncing) { again = true; return; }
  syncing = true;
  flushAll();
  set({ syncStatus: 'syncing', syncMessage: '' });
  try {
    const outcomes: Outcome[] = [];
    if (cloudOn()) outcomes.push(await syncCloud());
    if (githubConfigured()) outcomes.push(await syncGithub());
    const login = outcomes.find((o): o is Extract<Outcome, { kind: 'login' }> => o.kind === 'login');
    const error = outcomes.find((o): o is Extract<Outcome, { kind: 'error' }> => o.kind === 'error');
    const offline = outcomes.some((o) => o.kind === 'offline');
    if (login) set({ syncStatus: 'login', syncMessage: login.msg });
    else if (error) set({ syncStatus: 'error', syncMessage: error.msg });
    else if (offline) {
      set({ syncStatus: 'offline', syncMessage: 'Sin conexión: se sincroniza cuando vuelva' });
      retryTimer = setTimeout(() => void syncNow(), 30_000); // sin señal o muy lenta: no es un error, se reintenta solo
    } else {
      const msgs = outcomes.map((o) => (o.kind === 'ok' ? o.msg : '')).filter(Boolean);
      set({ syncStatus: 'ok', syncAt: Math.max(syncState.lastAt, cloudState.lastAt), syncMessage: msgs.length ? msgs.join(' · ') : 'Todo al día' });
    }
  } finally {
    syncing = false;
    if (again) { again = false; scheduleSync(); }
  }
}

export async function disconnectSync() {
  syncState = { files: {}, lastAt: 0 };
  await db.kvSet('sync', syncState);
  setSettings({ sync: { ...get().settings.sync, token: '', repo: '', branch: '' } });
  set({ syncStatus: syncConfigured() ? 'idle' : 'off', syncMessage: '', syncAt: cloudState.lastAt });
}

/* ───────────── Cuenta: entrar y salir ───────────── */

/** Borra de este teléfono todas las notas, carpetas y fotos (para cuando cambia la persona que usa el teléfono). */
export async function wipeLocalData() {
  flushAll();
  for (const k of await db.keys('notes')) await db.del('notes', k);
  for (const k of await db.keys('folders')) await db.del('folders', k);
  for (const k of await db.keys('images')) await db.del('images', k);
  syncState = { files: {}, lastAt: 0 };
  cloudState = EMPTY_CLOUD;
  await db.kvSet('sync', syncState);
  await db.kvSet('cloudsync', cloudState);
  set({ notes: {}, folders: {}, syncAt: 0 });
}

/** ¿Este teléfono tiene notas de otra cuenta distinta a la que acaba de entrar? */
export const hasOtherAccountData = (uid: string) => !!cloudState.uid && cloudState.uid !== uid;

/** Se llama justo después de iniciar sesión: arranca la sincronización (sube lo que había en el teléfono y baja lo de la cuenta). */
export function afterLogin(_s: Session) {
  void loadAdminFlag();
  set({ syncStatus: 'idle', syncMessage: '' });
  void syncNow();
}

/** Intenta una última sincronización antes de cerrar sesión. Devuelve true si quedó todo guardado en la cuenta. */
export async function syncBeforeLogout(): Promise<boolean> {
  if (!cloudOn() || !navigator.onLine) return !cloudOn();
  const r = await syncCloud();
  return r.kind === 'ok';
}

export async function logout(wipe: boolean) {
  await signOut();
  if (wipe) await wipeLocalData();
  set({ syncStatus: githubConfigured() ? 'idle' : 'off', syncMessage: '' });
}

/* ───────────── Copia de seguridad ───────────── */

export async function importAll(data: { notes?: Note[]; folders?: Folder[]; images?: { name: string; data: string }[] }) {
  const notes = { ...get().notes };
  const folders = { ...get().folders };
  for (const f of data.folders ?? []) if (f?.id && !folders[f.id]) { folders[f.id] = f; await db.put('folders', f); }
  for (const n of data.notes ?? []) {
    if (!n?.id) continue;
    const cur = notes[n.id];
    if (!cur || cur.updatedAt < n.updatedAt) { notes[n.id] = n; await db.put('notes', n); }
  }
  for (const im of data.images ?? []) {
    const bin = atob(im.data.split(',')[1] ?? '');
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    await putImageBytes(im.name, bytes);
  }
  set({ notes, folders });
  scheduleSync();
}
