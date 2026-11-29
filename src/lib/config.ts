// Servidor de cuentas y notas en la nube. La clave "publishable" es pública por diseño (la usa cualquier navegador):
// lo que protege los datos son las reglas del servidor, que dejan a cada cuenta ver solo lo suyo.
export const CLOUD = {
  url: 'https://ymfnnoksuccktjakymnb.supabase.co',
  key: 'sb_publishable_zqG5YidGNfYQGTCfi3-yxg_p1gls28j',
} as const;

/** Dirección pública de la app (se usa en el mensaje de invitación). */
export const APP_URL = 'https://nicotassi.github.io/apunte/';
