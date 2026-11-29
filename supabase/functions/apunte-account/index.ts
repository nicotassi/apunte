// Apunte: cuentas. Crear cuenta (solo con invitación), recuperar contraseña con el código de recuperación,
// renovar ese código y borrar la cuenta con todos sus datos.
import { createClient } from 'npm:@supabase/supabase-js@2';

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false, autoRefreshToken: false } });

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

// Código de recuperación: 20 caracteres al azar (~100 bits), sin letras que se confunden
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newRecovery = () => {
  const b = crypto.getRandomValues(new Uint8Array(20));
  return [...b].map((x) => ALPHA[x % 32]).join('').match(/.{5}/g)!.join('-');
};
const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');

// Límite de intentos por hora (contra adivinar códigos o contraseñas)
async function limited(key: string, max: number): Promise<boolean> {
  const since = new Date(Date.now() - 3600_000).toISOString();
  const { count } = await admin.from('apunte_attempts').select('*', { count: 'exact', head: true }).eq('key', key).gte('at', since);
  if ((count ?? 0) >= max) return true;
  await admin.from('apunte_attempts').insert({ key });
  if (Math.random() < 0.05) await admin.from('apunte_attempts').delete().lt('at', new Date(Date.now() - 86400_000).toISOString());
  return false;
}

async function who(req: Request): Promise<string | null> {
  const jwt = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!jwt) return null;
  const { data } = await admin.auth.getUser(jwt);
  return data.user?.id ?? null;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (req.method !== 'POST') return json(405, { error: 'Método no permitido' });
  let b: Record<string, unknown> = {};
  try { b = await req.json(); } catch { return json(400, { error: 'Pedido inválido' }); }
  const ip = (req.headers.get('x-forwarded-for') || 'sin-ip').split(',')[0].trim();
  const action = String(b.action || '');

  try {
    if (action === 'signup') {
      const email = String(b.email || '').trim().toLowerCase();
      const password = String(b.password || '');
      const code = String(b.invite || '').trim().toUpperCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200) return json(400, { error: 'Ese email no parece válido' });
      if (password.length < 8 || password.length > 72) return json(400, { error: 'La contraseña tiene que tener entre 8 y 72 caracteres' });
      if (await limited('signup:' + ip, 10)) return json(429, { error: 'Demasiados intentos. Probá de nuevo más tarde.' });

      const { data: inv } = await admin.from('apunte_invites').select('*').eq('code', code).maybeSingle();
      if (!inv || inv.revoked || inv.uses >= inv.max_uses || (inv.expires_at && new Date(inv.expires_at) < new Date())) {
        return json(400, { error: 'El código de invitación no es válido o ya se usó' });
      }
      // se reserva un uso de la invitación de forma atómica (si dos personas la usan a la vez, una sola gana)
      const { data: reserved } = await admin.from('apunte_invites').update({ uses: inv.uses + 1 }).eq('code', code).eq('uses', inv.uses).select('code');
      if (!reserved?.length) return json(409, { error: 'Probá de nuevo en un momento' });

      // El cerrojo de la base de datos solo deja crear cuentas que traigan esta clave secreta (que solo conoce esta función)
      const { data: gate } = await admin.from('apunte_secrets').select('value').eq('name', 'signup_gate').single();
      const { data: created, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { apunte_gate: gate?.value } });
      if (error || !created?.user) {
        console.error('createUser', error?.message);
        await admin.rpc('apunte_release_invite', { p_code: code });
        if (/already|registered|exists/i.test(error?.message || '')) return json(409, { error: 'Ese email ya tiene una cuenta. Probá iniciar sesión.' });
        return json(500, { error: 'No se pudo crear la cuenta' });
      }
      const uid = created.user.id;
      await admin.auth.admin.updateUserById(uid, { user_metadata: { apunte_gate: null } }); // la clave no queda guardada en la cuenta
      const recovery = newRecovery();
      await admin.from('apunte_profiles').insert({ user_id: uid, email, invite_code: code, recovery_hash: await sha(norm(recovery)) });
      if (inv.makes_admin) await admin.from('apunte_admins').insert({ user_id: uid });
      return json(200, { ok: true, recovery });
    }

    if (action === 'reset') {
      const email = String(b.email || '').trim().toLowerCase();
      const recovery = String(b.recovery || '');
      const password = String(b.password || '');
      if (password.length < 8 || password.length > 72) return json(400, { error: 'La contraseña tiene que tener entre 8 y 72 caracteres' });
      if ((await limited('reset:' + email, 5)) || (await limited('resetip:' + ip, 20))) return json(429, { error: 'Demasiados intentos. Probá de nuevo más tarde.' });
      const { data: prof } = await admin.from('apunte_profiles').select('user_id, recovery_hash').eq('email', email).maybeSingle();
      if (!prof || !prof.recovery_hash || prof.recovery_hash !== (await sha(norm(recovery)))) {
        return json(400, { error: 'El email o el código de recuperación no son correctos' });
      }
      const { error } = await admin.auth.admin.updateUserById(prof.user_id, { password });
      if (error) return json(400, { error: 'No se pudo cambiar la contraseña' });
      const next = newRecovery(); // el código se usa una sola vez: se entrega uno nuevo
      await admin.from('apunte_profiles').update({ recovery_hash: await sha(norm(next)) }).eq('user_id', prof.user_id);
      return json(200, { ok: true, recovery: next });
    }

    if (action === 'new_recovery') {
      const uid = await who(req);
      if (!uid) return json(401, { error: 'Hace falta iniciar sesión' });
      const next = newRecovery();
      await admin.from('apunte_profiles').update({ recovery_hash: await sha(norm(next)) }).eq('user_id', uid);
      return json(200, { ok: true, recovery: next });
    }

    if (action === 'delete_account') {
      const uid = await who(req);
      if (!uid) return json(401, { error: 'Hace falta iniciar sesión' });
      for (let i = 0; i < 100; i++) {
        const { data: files } = await admin.storage.from('apunte-images').list(uid, { limit: 100 });
        if (!files?.length) break;
        await admin.storage.from('apunte-images').remove(files.map((f) => `${uid}/${f.name}`));
      }
      const { error } = await admin.auth.admin.deleteUser(uid); // borra también sus notas, su perfil y sus permisos
      if (error) return json(500, { error: 'No se pudo borrar la cuenta' });
      return json(200, { ok: true });
    }

    return json(400, { error: 'Acción desconocida' });
  } catch (e) {
    console.error(e);
    return json(500, { error: 'Error del servidor' });
  }
});
