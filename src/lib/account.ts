import { create } from 'zustand';
import { CLOUD } from './config';
import { OfflineError } from './sync';

/** Error con un mensaje que se le puede mostrar a la persona tal cual. */
export class AccountError extends Error {}

export interface Session {
  access_token: string;
  refresh_token: string;
  expires_at: number; // segundos
  user: { id: string; email: string };
}

const KEY = 'apunte.session';

function load(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null');
    return s?.access_token && s?.refresh_token && s?.user?.id ? (s as Session) : null;
  } catch {
    return null;
  }
}

export const useAccount = create<{ session: Session | null; needsLogin: boolean; admin: boolean }>(() => ({ session: load(), needsLogin: false, admin: false }));
const get = () => useAccount.getState();

function setSession(s: Session | null, needsLogin = false) {
  try { if (s) localStorage.setItem(KEY, JSON.stringify(s)); else localStorage.removeItem(KEY); } catch { /* sin almacenamiento */ }
  useAccount.setState({ session: s, needsLogin, ...(s ? {} : { admin: false }) });
}

/** Pedido al servidor con tiempo máximo: con señal débil no se queda esperando para siempre. */
async function raw(path: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await fetch(CLOUD.url + path, { ...init, signal: ctl.signal, headers: { apikey: CLOUD.key, ...(init.headers as Record<string, string>) } });
  } catch {
    throw new OfflineError('Sin conexión con el servidor');
  } finally {
    clearTimeout(timer);
  }
}

const jsonHeaders = { 'Content-Type': 'application/json' };
const asSession = (d: { access_token: string; refresh_token: string; expires_at?: number; expires_in?: number; user: { id: string; email: string } }): Session => ({
  access_token: d.access_token,
  refresh_token: d.refresh_token,
  expires_at: d.expires_at ?? Math.floor(Date.now() / 1000) + (d.expires_in ?? 3600),
  user: { id: d.user.id, email: d.user.email },
});

let refreshing: Promise<Session> | null = null;

/** Renueva la sesión. Si no hay conexión, se mantiene la sesión (se reintenta después); si el servidor la rechaza, hay que volver a entrar. */
function refresh(): Promise<Session> {
  return (refreshing ??= (async () => {
    try {
      const s = get().session;
      if (!s) throw new AccountError('Iniciá sesión');
      const r = await raw('/auth/v1/token?grant_type=refresh_token', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ refresh_token: s.refresh_token }) });
      if (r.status === 400 || r.status === 401 || r.status === 403) {
        useAccount.setState({ needsLogin: true });
        throw new AccountError('La sesión venció. Volvé a iniciar sesión.');
      }
      if (!r.ok) throw new OfflineError('El servidor no responde');
      const ns = asSession(await r.json());
      setSession(ns);
      return ns;
    } finally {
      refreshing = null;
    }
  })());
}

/** Un token vigente para hablar con el servidor. */
export async function getToken(): Promise<string> {
  const s = get().session;
  if (!s) throw new AccountError('Iniciá sesión');
  if (get().needsLogin) throw new AccountError('La sesión venció. Volvé a iniciar sesión.');
  if (s.expires_at - 60 > Date.now() / 1000) return s.access_token;
  return (await refresh()).access_token;
}

async function errorFrom(r: Response, fallback: string): Promise<AccountError> {
  const d = await r.json().catch(() => ({}));
  return new AccountError(d?.error || d?.msg || d?.message || fallback);
}

export async function signIn(email: string, password: string): Promise<Session> {
  const r = await raw('/auth/v1/token?grant_type=password', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ email: email.trim().toLowerCase(), password }) });
  if (!r.ok) {
    if (r.status === 400) throw new AccountError('El email o la contraseña no son correctos');
    throw await errorFrom(r, 'No se pudo iniciar sesión');
  }
  const s = asSession(await r.json());
  setSession(s);
  return s;
}

async function fn<T>(action: string, body: Record<string, unknown> = {}, auth = false): Promise<T> {
  const headers: Record<string, string> = { ...jsonHeaders };
  if (auth) headers.Authorization = `Bearer ${await getToken()}`;
  const r = await raw('/functions/v1/apunte-account', { method: 'POST', headers, body: JSON.stringify({ action, ...body }) }, 30_000);
  if (!r.ok) throw await errorFrom(r, 'No se pudo completar la acción');
  return (await r.json()) as T;
}

/** ¿Sirve este código de invitación? (para avisar antes de crear la cuenta) */
export async function checkInvite(code: string): Promise<boolean> {
  const r = await raw('/rest/v1/rpc/apunte_check_invite', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ p_code: code }) });
  return r.ok && (await r.json()) === true;
}

/** Crea la cuenta y entra. Devuelve el código de recuperación (se muestra una sola vez). */
export async function signUp(email: string, password: string, invite: string): Promise<string> {
  const d = await fn<{ recovery: string }>('signup', { email, password, invite });
  await signIn(email, password);
  return d.recovery;
}

/** Recupera el acceso con el código de recuperación. Devuelve el código nuevo. */
export async function resetPassword(email: string, recovery: string, password: string): Promise<string> {
  const d = await fn<{ recovery: string }>('reset', { email, recovery, password });
  await signIn(email, password);
  return d.recovery;
}

export async function newRecoveryCode(): Promise<string> {
  return (await fn<{ recovery: string }>('new_recovery', {}, true)).recovery;
}

export async function changePassword(password: string): Promise<void> {
  if (password.length < 8) throw new AccountError('La contraseña tiene que tener al menos 8 caracteres');
  const r = await raw('/auth/v1/user', { method: 'PUT', headers: { ...jsonHeaders, Authorization: `Bearer ${await getToken()}` }, body: JSON.stringify({ password }) });
  if (!r.ok) throw await errorFrom(r, 'No se pudo cambiar la contraseña');
}

export async function signOut(): Promise<void> {
  const s = get().session;
  setSession(null);
  // scope=local: se cierra solo la sesión de este teléfono (las de tus otros dispositivos siguen abiertas)
  if (s) void raw('/auth/v1/logout?scope=local', { method: 'POST', headers: { Authorization: `Bearer ${s.access_token}` } }, 8000).catch(() => {});
}

export async function deleteAccount(): Promise<void> {
  await fn('delete_account', {}, true);
  setSession(null);
}

/* ───────── Administración de invitaciones (solo para cuentas administradoras) ───────── */

async function rpc<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const r = await raw(`/rest/v1/rpc/${name}`, { method: 'POST', headers: { ...jsonHeaders, Authorization: `Bearer ${await getToken()}` }, body: JSON.stringify(args) });
  if (!r.ok) throw await errorFrom(r, 'No se pudo completar la acción');
  return (await r.json()) as T;
}

export async function loadAdminFlag(): Promise<boolean> {
  try {
    const a = await rpc<boolean>('apunte_is_admin');
    useAccount.setState({ admin: a === true });
    return a === true;
  } catch {
    return get().admin;
  }
}

export interface Invite { code: string; label: string; max_uses: number; uses: number; expires_at: string | null; revoked: boolean; created_at: string }
export const listInvites = () => rpc<Invite[]>('apunte_admin_list_invites');
export const createInvite = (label: string, maxUses: number, days: number) => rpc<string>('apunte_admin_create_invite', { p_label: label, p_max_uses: maxUses, p_days: days });
export const revokeInvite = (code: string) => rpc<null>('apunte_admin_revoke_invite', { p_code: code });
export const adminStats = () => rpc<{ users: number; notes: number; open_invites: number }>('apunte_admin_stats');
