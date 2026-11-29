import { useEffect, useState } from 'react';
import { useAuthUI, markWelcomed } from '../lib/authui';
import { AccountError, checkInvite, resetPassword, signIn, signOut, signUp, useAccount, type Session } from '../lib/account';
import { OfflineError } from '../lib/sync';
import { afterLogin, hasOtherAccountData, wipeLocalData } from '../lib/store';
import { Icon } from './Icons';

const message = (e: unknown) =>
  e instanceof OfflineError ? 'No hay conexión. Para crear la cuenta o entrar hace falta internet.'
  : e instanceof AccountError ? e.message
  : 'Algo salió mal. Probá de nuevo.';

/** Después de entrar: si este teléfono tenía notas de otra cuenta, hay que decidir antes de mezclarlas. */
async function finishLogin(s: Session): Promise<boolean> {
  if (hasOtherAccountData(s.user.id)) {
    if (!confirm('Este teléfono tiene notas de otra cuenta.\n\nPara entrar con esta cuenta se borran de este teléfono (siguen guardadas en la otra cuenta). ¿Continuar?')) {
      await signOut();
      return false;
    }
    await wipeLocalData();
  }
  afterLogin(s);
  return true;
}

function Field({ label, type = 'text', value, onChange, auto, hint, upper }: { label: string; type?: string; value: string; onChange: (v: string) => void; auto?: string; hint?: string; upper?: boolean }) {
  const [show, setShow] = useState(false);
  const isPw = type === 'password';
  return (
    <label className="auth-field">
      <span>{label}</span>
      <div className="auth-input">
        <input
          type={isPw && show ? 'text' : type}
          value={value}
          autoComplete={auto}
          autoCapitalize={upper ? 'characters' : 'none'}
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => onChange(upper ? e.target.value.toUpperCase() : e.target.value)}
        />
        {isPw && <button type="button" className="auth-show" onClick={() => setShow(!show)} tabIndex={-1}>{show ? 'Ocultar' : 'Mostrar'}</button>}
      </div>
      {hint && <small className="muted">{hint}</small>}
    </label>
  );
}

function Shell({ title, sub, onBack, children }: { title: string; sub?: string; onBack?: () => void; children: React.ReactNode }) {
  return (
    <div className="auth-screen">
      <div className="auth-card">
        {onBack && <button className="icon-btn auth-back" onClick={onBack} aria-label="Volver" type="button"><Icon name="back" /></button>}
        <div className="auth-mark"><Icon name="notes" size={24} /></div>
        <h1 className="auth-title">{title}</h1>
        {sub && <p className="muted auth-sub">{sub}</p>}
        {children}
      </div>
    </div>
  );
}

function Welcome() {
  const { open, close } = useAuthUI();
  return (
    <Shell title="Apunte" sub="Tus notas, rápidas y ordenadas. Con una cuenta las tenés guardadas en la nube y en todos tus dispositivos.">
      <div className="auth-actions">
        <button className="btn primary" onClick={() => { markWelcomed(); open('signup'); }} type="button">Crear cuenta</button>
        <button className="btn" onClick={() => { markWelcomed(); open('login'); }} type="button">Ya tengo cuenta</button>
        <button className="btn ghost" onClick={() => { markWelcomed(); close(); }} type="button">Usar sin cuenta</button>
      </div>
      <p className="muted tiny auth-note">Sin cuenta, tus notas se guardan solo en este teléfono. Podés crear la cuenta más tarde desde Ajustes y se suben todas.</p>
    </Shell>
  );
}

function SignUp() {
  const { open, close, showRecovery } = useAuthUI();
  const [email, setEmail] = useState('');
  const [pw, setPw] = useState('');
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setErr('');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())) return setErr('Escribí un email válido');
    if (pw.length < 8) return setErr('La contraseña tiene que tener al menos 8 caracteres');
    if (!code.trim()) return setErr('Falta el código de invitación');
    setBusy(true);
    try {
      if (!(await checkInvite(code))) return setErr('El código de invitación no es válido o ya se usó');
      const recovery = await signUp(email, pw, code);
      markWelcomed();
      const s = useAccount.getState().session!;
      if (await finishLogin(s)) showRecovery(recovery); else close();
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell title="Crear cuenta" sub="Necesitás un código de invitación. Pedíselo a quien te pasó el link." onBack={() => open('welcome')}>
      <form className="auth-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Field label="Email" type="email" value={email} onChange={setEmail} auto="email" />
        <Field label="Contraseña" type="password" value={pw} onChange={setPw} auto="new-password" hint="Al menos 8 caracteres." />
        <Field label="Código de invitación" value={code} onChange={setCode} upper hint="Por ejemplo: AB12-CD34-EF56-GH78" />
        {err && <div className="auth-err">{err}</div>}
        <button className="btn primary" disabled={busy} type="submit">{busy ? 'Creando…' : 'Crear cuenta'}</button>
        <button className="btn ghost" onClick={() => open('login')} type="button">Ya tengo cuenta</button>
      </form>
    </Shell>
  );
}

function Login() {
  const { open, close } = useAuthUI();
  const [email, setEmail] = useState(useAccount.getState().session?.user.email ?? '');
  const [pw, setPw] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setErr('');
    if (!email.trim() || !pw) return setErr('Completá el email y la contraseña');
    setBusy(true);
    try {
      const s = await signIn(email, pw);
      markWelcomed();
      await finishLogin(s);
      close();
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell title="Iniciar sesión" onBack={() => open('welcome')}>
      <form className="auth-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Field label="Email" type="email" value={email} onChange={setEmail} auto="email" />
        <Field label="Contraseña" type="password" value={pw} onChange={setPw} auto="current-password" />
        {err && <div className="auth-err">{err}</div>}
        <button className="btn primary" disabled={busy} type="submit">{busy ? 'Entrando…' : 'Entrar'}</button>
        <button className="btn ghost" onClick={() => open('reset')} type="button">Olvidé mi contraseña</button>
        <button className="btn ghost" onClick={() => open('signup')} type="button">Crear cuenta</button>
      </form>
    </Shell>
  );
}

function Reset() {
  const { open, close, showRecovery } = useAuthUI();
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [pw, setPw] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setErr('');
    if (!email.trim() || !code.trim()) return setErr('Completá el email y el código de recuperación');
    if (pw.length < 8) return setErr('La contraseña nueva tiene que tener al menos 8 caracteres');
    setBusy(true);
    try {
      const recovery = await resetPassword(email, code, pw);
      const s = useAccount.getState().session!;
      if (await finishLogin(s)) showRecovery(recovery); else close();
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell title="Recuperar el acceso" sub="Usá el código de recuperación que te mostramos al crear la cuenta." onBack={() => open('login')}>
      <form className="auth-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Field label="Email" type="email" value={email} onChange={setEmail} auto="email" />
        <Field label="Código de recuperación" value={code} onChange={setCode} upper hint="Son 20 letras y números, en grupos de 5." />
        <Field label="Contraseña nueva" type="password" value={pw} onChange={setPw} auto="new-password" />
        {err && <div className="auth-err">{err}</div>}
        <button className="btn primary" disabled={busy} type="submit">{busy ? 'Cambiando…' : 'Cambiar contraseña y entrar'}</button>
        <p className="muted tiny">Si no tenés el código, pedile ayuda a quien te dio la invitación.</p>
      </form>
    </Shell>
  );
}

function Recovery() {
  const { recovery, close } = useAuthUI();
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const copy = async () => { try { await navigator.clipboard.writeText(recovery); setCopied(true); } catch { /* el usuario lo anota a mano */ } };
  return (
    <Shell title="Tu código de recuperación" sub="Es la única forma de recuperar tu cuenta si olvidás la contraseña. Guardalo en un lugar seguro: no se vuelve a mostrar.">
      <div className="recovery-code" aria-label="Código de recuperación">{recovery}</div>
      <div className="auth-actions">
        <button className="btn" onClick={() => void copy()} type="button"><Icon name="copy" size={16} /> {copied ? 'Copiado' : 'Copiar código'}</button>
      </div>
      <label className="check-row small"><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> Ya lo guardé en un lugar seguro</label>
      <button className="btn primary" disabled={!saved} onClick={close} type="button">Continuar</button>
    </Shell>
  );
}

/** Todas las pantallas de cuenta, una sobre la otra. */
export function AuthFlow() {
  const screen = useAuthUI((s) => s.screen);
  useEffect(() => {
    if (!screen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, [screen]);
  if (!screen) return null;
  return screen === 'welcome' ? <Welcome /> : screen === 'signup' ? <SignUp /> : screen === 'login' ? <Login /> : screen === 'reset' ? <Reset /> : <Recovery />;
}
