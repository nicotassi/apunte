import { useEffect, useState } from 'react';
import { useAccount, adminStats, changePassword, createInvite, deleteAccount, listInvites, newRecoveryCode, revokeInvite, AccountError, type Invite } from '../lib/account';
import { useAuthUI } from '../lib/authui';
import { logout, syncBeforeLogout, syncNow, useStore, wipeLocalData } from '../lib/store';
import { APP_URL } from '../lib/config';
import { ago } from '../lib/util';
import { OfflineError } from '../lib/sync';
import { Icon } from './Icons';
import { Sheet, SheetItem } from './ui';

const errText = (e: unknown) => (e instanceof OfflineError ? 'No hay conexión.' : e instanceof AccountError ? e.message : 'Algo salió mal. Probá de nuevo.');

const inviteText = (code: string) => `Te invito a Apunte, una app de notas.\n\n1) Abrí este link en el celular: ${APP_URL}\n   (en el menú del navegador elegí "Instalar app" o "Agregar a pantalla de inicio")\n2) Tocá "Crear cuenta" y usá este código de invitación: ${code}`;

async function share(text: string): Promise<'shared' | 'copied' | 'failed'> {
  try {
    if (navigator.share) { await navigator.share({ text }); return 'shared'; }
  } catch { /* cancelado: se copia igual */ }
  try { await navigator.clipboard.writeText(text); return 'copied'; } catch { return 'failed'; }
}

function Invites() {
  const [list, setList] = useState<Invite[]>([]);
  const [stats, setStats] = useState<{ users: number; notes: number; open_invites: number } | null>(null);
  const [label, setLabel] = useState('');
  const [uses, setUses] = useState(1);
  const [msg, setMsg] = useState('');
  const load = async () => {
    try { setList(await listInvites()); setStats(await adminStats()); } catch (e) { setMsg(errText(e)); }
  };
  useEffect(() => { void load(); }, []);
  const create = async () => {
    setMsg('');
    try {
      const code = await createInvite(label.trim(), uses, 30);
      setLabel('');
      await load();
      const r = await share(inviteText(code));
      setMsg(r === 'copied' ? `Invitación ${code} creada. El mensaje quedó copiado: pegalo donde quieras.` : r === 'shared' ? '' : `Invitación creada: ${code}`);
    } catch (e) { setMsg(errText(e)); }
  };
  const open = list.filter((i) => !i.revoked && i.uses < i.max_uses && (!i.expires_at || new Date(i.expires_at) > new Date()));
  return (
    <section className="set-sec">
      <h3 className="h3">Invitaciones <span className="muted small">· solo para vos</span></h3>
      {stats && <p className="muted small">{stats.users} {stats.users === 1 ? 'persona usa' : 'personas usan'} Apunte · {stats.notes} notas guardadas en total</p>}
      <p className="muted small">Para que alguien cree su cuenta necesita un código. Cada código se puede usar una cantidad limitada de veces y vence a los 30 días.</p>
      <input className="field" placeholder="¿Para quién es? (opcional, solo lo ves vos)" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} />
      <div className="row gap" style={{ marginBottom: '0.7rem' }}>
        <label className="small" style={{ flex: 1 }}>Personas que pueden usarlo
          <select className="field" value={uses} onChange={(e) => setUses(Number(e.target.value))} style={{ marginTop: '0.3rem', marginBottom: 0 }}>
            {[1, 2, 3, 5, 10, 25].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
      </div>
      <button className="btn primary" onClick={() => void create()} type="button"><Icon name="plus" size={16} /> Crear invitación y compartir</button>
      {msg && <p className="small set-msg">{msg}</p>}
      {open.length > 0 && <div className="group-label" style={{ margin: '1rem 0 0.4rem' }}>Códigos activos</div>}
      {open.map((i) => (
        <div className="invite-row" key={i.code}>
          <div className="grow">
            <div className="invite-code">{i.code}</div>
            <div className="muted tiny">{i.label || 'Sin nombre'} · usado {i.uses} de {i.max_uses}</div>
          </div>
          <button className="icon-btn" aria-label="Compartir invitación" onClick={() => void share(inviteText(i.code)).then((r) => r === 'copied' && setMsg('Mensaje copiado'))} type="button"><Icon name="copy" size={18} /></button>
          <button className="icon-btn" aria-label="Anular invitación" onClick={async () => { if (confirm(`¿Anular la invitación ${i.code}?`)) { try { await revokeInvite(i.code); await load(); } catch (e) { setMsg(errText(e)); } } }} type="button"><Icon name="close" size={18} /></button>
        </div>
      ))}
    </section>
  );
}

export function AccountSettings() {
  const session = useAccount((s) => s.session);
  const admin = useAccount((s) => s.admin);
  const needsLogin = useAccount((s) => s.needsLogin);
  const sync = useStore((s) => ({ status: s.syncStatus, msg: s.syncMessage, at: s.syncAt }));
  const open = useAuthUI((s) => s.open);
  const showRecovery = useAuthUI((s) => s.showRecovery);
  const [msg, setMsg] = useState('');
  const [pw, setPw] = useState('');
  const [pwOpen, setPwOpen] = useState(false);
  const [out, setOut] = useState<null | 'ask' | 'working'>(null);
  const [clean, setClean] = useState(true);

  if (!session) {
    return (
      <section className="set-sec">
        <h3 className="h3">Cuenta</h3>
        <p className="muted small">Con una cuenta tus notas quedan guardadas en la nube y las ves en todos tus dispositivos. Sin cuenta, se guardan solo en este teléfono.</p>
        <div className="col gap">
          <button className="btn primary" onClick={() => open('signup')} type="button">Crear cuenta</button>
          <button className="btn" onClick={() => open('login')} type="button">Iniciar sesión</button>
        </div>
      </section>
    );
  }

  const startLogout = async () => {
    setOut('working');
    setClean(await syncBeforeLogout());
    setOut('ask');
  };
  const doLogout = async (wipe: boolean) => { await logout(wipe); setOut(null); };

  return (
    <>
      <section className="set-sec">
        <h3 className="h3">Cuenta</h3>
        <div className="sync-card">
          <Icon name="cloud" size={18} />
          <div>
            <div><b>{session.user.email}</b></div>
            <div className={`small ${sync.status === 'error' || sync.status === 'login' || needsLogin ? 'bad' : 'muted'}`}>
              {needsLogin ? 'La sesión venció: volvé a iniciar sesión' : sync.status === 'syncing' ? 'Sincronizando…' : sync.status === 'offline' ? 'Sin conexión: se sincroniza al volver' : sync.status === 'error' || sync.status === 'login' ? sync.msg : `${sync.msg || 'Conectada'}${sync.at ? ` · ${ago(sync.at)}` : ''}`}
            </div>
          </div>
        </div>
        <div className="col gap">
          {needsLogin ? <button className="btn primary" onClick={() => open('login')} type="button">Iniciar sesión</button>
            : <button className="btn primary" onClick={() => void syncNow()} disabled={sync.status === 'syncing'} type="button">Sincronizar ahora</button>}
          <button className="btn" onClick={() => setPwOpen(!pwOpen)} type="button">Cambiar contraseña</button>
          {pwOpen && (
            <div>
              <input className="field" type="password" placeholder="Contraseña nueva (mínimo 8)" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" />
              <button className="btn primary" onClick={async () => { try { await changePassword(pw); setPw(''); setPwOpen(false); setMsg('Contraseña cambiada'); } catch (e) { setMsg(errText(e)); } }} type="button">Guardar contraseña</button>
            </div>
          )}
          <button className="btn" onClick={async () => { if (!confirm('Se crea un código nuevo y el anterior deja de servir. ¿Seguir?')) return; try { showRecovery(await newRecoveryCode()); } catch (e) { setMsg(errText(e)); } }} type="button">Código de recuperación nuevo</button>
          <button className="btn" onClick={() => void startLogout()} disabled={out === 'working'} type="button">{out === 'working' ? 'Guardando antes de salir…' : 'Cerrar sesión'}</button>
          <button className="btn danger" onClick={async () => {
            if (prompt('Se borra tu cuenta con TODAS tus notas y fotos, de la nube y de este teléfono. No se puede deshacer.\n\nPara confirmar, escribí BORRAR') !== 'BORRAR') return;
            try { await deleteAccount(); await wipeLocalData(); setMsg('Cuenta borrada'); } catch (e) { setMsg(errText(e)); }
          }} type="button"><Icon name="trash" size={16} /> Borrar mi cuenta</button>
        </div>
        {msg && <p className="small set-msg">{msg}</p>}
      </section>

      {admin && <Invites />}

      {out === 'ask' && (
        <Sheet title="Cerrar sesión" onClose={() => setOut(null)}>
          {!clean && <p className="small bad" style={{ padding: '0 0.7rem' }}>No se pudo guardar lo último en la nube (¿sin conexión?). Si borrás las notas de este teléfono, lo que escribiste desde la última sincronización se pierde.</p>}
          <SheetItem icon="trash" label="Salir y borrar las notas de este teléfono" sub={clean ? 'siguen en tu cuenta' : 'puede perder lo último'} danger={!clean} onClick={() => void doLogout(true)} />
          <SheetItem icon="notes" label="Salir pero dejar las notas acá" sub="solo si el teléfono es tuyo" onClick={() => void doLogout(false)} />
        </Sheet>
      )}
    </>
  );
}
