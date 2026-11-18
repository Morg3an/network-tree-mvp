/**
 * The one inline script the app renders itself (`__root.tsx` <head>): applies
 * the stored light theme before first paint. The CSP allows it by its
 * sha256 hash (`lib/csp.ts`), so any change to this text changes the hash
 * automatically — never inline a copy elsewhere.
 */
export const THEME_INIT_SCRIPT =
  "try{if(localStorage.getItem('theme')==='light')document.documentElement.classList.remove('dark')}catch(e){}";
