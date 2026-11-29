import { create } from 'zustand';

export type AuthScreen = null | 'welcome' | 'login' | 'signup' | 'reset' | 'recovery';

interface AuthUI {
  screen: AuthScreen;
  recovery: string; // código de recuperación que se está mostrando
  open: (s: Exclude<AuthScreen, null>) => void;
  close: () => void;
  showRecovery: (code: string) => void;
}

export const useAuthUI = create<AuthUI>((set) => ({
  screen: null,
  recovery: '',
  open: (screen) => set({ screen }),
  close: () => set({ screen: null, recovery: '' }),
  showRecovery: (recovery) => set({ screen: 'recovery', recovery }),
}));

const WELCOMED = 'apunte.welcomed';
export const wasWelcomed = () => { try { return localStorage.getItem(WELCOMED) === '1'; } catch { return true; } };
export const markWelcomed = () => { try { localStorage.setItem(WELCOMED, '1'); } catch { /* sin almacenamiento */ } };
