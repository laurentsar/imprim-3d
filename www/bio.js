// Verrou empreinte digitale pour l'accès à Home Assistant (prise de l'imprimante).
//
// APK : plugin @capgo/capacitor-native-biometric. Le jeton HA est rangé dans le
// Keystore Android, chiffré par une clé matérielle qui exige l'empreinte à
// chaque lecture (AccessControl.BIOMETRY_ANY) : il n'est plus dans localStorage
// ni dans la sauvegarde automatique.
// PWA : WebAuthn (authentificateur du téléphone, vérification de l'utilisateur
// obligatoire). Simple verrou local : le jeton reste dans le stockage du
// navigateur, seule l'APK le chiffre.
//
// Une fois déverrouillé, le jeton reste en mémoire 5 min au plus, et il est
// oublié dès que l'appli passe en arrière-plan.

const Cap = window.Capacitor;
const NB = () => Cap && Cap.Plugins && Cap.Plugins.NativeBiometric;
const KS_SERVER = 'com.laurent.imprim3d.ha';
const WA_KEY = 'imprim3d:webauthn';
const BIOMETRY_ANY = 2;
const TTL = 5 * 60e3;
const FRESH = 30e3;

let memToken = null, memAt = 0, lastAuth = 0;

export const isNativeBio = () => !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform() && NB());

document.addEventListener('visibilitychange', () => { if (document.hidden) lock(); });

export function lock() { memToken = null; memAt = 0; lastAuth = 0; }
export function unlocked() { return !!memToken && Date.now() - memAt < TTL; }
export function token() { return unlocked() ? memToken : null; }

const PROMPT = { title: 'Imprim 3D', subtitle: 'Accès à Home Assistant', negativeButtonText: 'Annuler', maxAttempts: 5 };

function niceError(e) {
  const c = Number(e && (e.code ?? e.errorCode));
  const m = String((e && e.message) || e || '');
  if (c === 16 || c === 11 || c === 15 || /cancel/i.test(m)) return new Error('Empreinte annulée');
  if (c === 3 || c === 14) return new Error('Aucune empreinte enregistrée sur le téléphone (Réglages Android → Sécurité)');
  if (c === 2 || c === 4) return new Error('Trop d\'essais : capteur bloqué, réessaie plus tard');
  if (c === 21) return new Error('Jeton absent du coffre (empreintes modifiées ?) : ressaisis-le dans ⚙️ Réglages');
  if (e && e.name === 'NotAllowedError') return new Error('Empreinte annulée ou refusée');
  return new Error('Empreinte : ' + (m || 'échec'));
}

// ---- disponibilité ----
export async function available() {
  if (isNativeBio()) {
    try {
      const r = await NB().isAvailable({ useFallback: false });
      return r && r.isAvailable ? { ok: true } : { ok: false, why: niceError({ code: r && r.errorCode }).message };
    } catch (e) { return { ok: false, why: niceError(e).message }; }
  }
  if (window.PublicKeyCredential && PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable) {
    try {
      if (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()) return { ok: true };
    } catch (e) { /* non disponible */ }
  }
  return { ok: false, why: 'Pas de lecteur d\'empreinte utilisable dans ce navigateur' };
}

// ---- WebAuthn (PWA) ----
const rnd = n => crypto.getRandomValues(new Uint8Array(n));
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

async function webauthnVerify() {
  let id = localStorage.getItem(WA_KEY);
  try {
    if (!id) {
      const c = await navigator.credentials.create({ publicKey: {
        challenge: rnd(32),
        rp: { name: 'Imprim 3D' },
        user: { id: rnd(16), name: 'imprim3d', displayName: 'Imprim 3D' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
        timeout: 60000,
      } });
      id = b64(c.rawId);
      localStorage.setItem(WA_KEY, id);
    }
    const a = await navigator.credentials.get({ publicKey: {
      challenge: rnd(32),
      allowCredentials: [{ type: 'public-key', id: unb64(id) }],
      userVerification: 'required',
      timeout: 60000,
    } });
    // Octet 32 des authenticatorData : bit UV (0x04) = utilisateur vérifié.
    const flags = new Uint8Array(a.response.authenticatorData)[32];
    if (!(flags & 0x04)) throw new Error('vérification de l\'utilisateur absente');
  } catch (e) {
    if (e && e.name === 'InvalidStateError') localStorage.removeItem(WA_KEY);
    throw niceError(e);
  }
}

// ---- vérification d'identité (avant chaque action) ----
export async function verify(reason) {
  if (Date.now() - lastAuth < FRESH) return;
  if (isNativeBio()) {
    try { await NB().verifyIdentity({ ...PROMPT, reason, description: reason }); } catch (e) { throw niceError(e); }
  } else {
    await webauthnVerify();
  }
  lastAuth = Date.now();
}

// ---- coffre du jeton (APK) ----
export async function hasStoredToken() {
  if (!isNativeBio()) return false;
  try { return !!(await NB().isCredentialsSaved({ server: KS_SERVER })).isSaved; } catch (e) { return false; }
}

export async function storeToken(tok) {
  const nb = NB();
  try { await nb.deleteCredentials({ server: KS_SERVER }); } catch (e) { /* rien à effacer */ }
  if (!tok) { lock(); return; }
  try {
    await nb.setCredentials({ server: KS_SERVER, username: 'ha', password: tok, accessControl: BIOMETRY_ANY,
      ...PROMPT, description: 'Ranger le jeton Home Assistant dans le coffre du téléphone' });
  } catch (e) { throw niceError(e); }
  memToken = tok; memAt = Date.now(); lastAuth = Date.now();
}

// Déverrouille le jeton. APK : lecture du coffre (empreinte). PWA : WebAuthn,
// puis le jeton fourni par fallback() (réglages ou sauvegarde).
export async function unlock(reason, fallback) {
  if (unlocked()) return memToken;
  let tok;
  if (isNativeBio()) {
    try {
      const c = await NB().getSecureCredentials({ server: KS_SERVER, ...PROMPT, description: reason });
      tok = c && c.password;
    } catch (e) { throw niceError(e); }
  } else {
    await webauthnVerify();
    tok = fallback();
  }
  if (!tok) throw new Error('Jeton Home Assistant manquant');
  memToken = tok; memAt = Date.now(); lastAuth = Date.now();
  return tok;
}
