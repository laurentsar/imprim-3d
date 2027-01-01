// Prise commandée de l'imprimante : Home Assistant, plugin OctoPrint
// « PSU Control » ou prise Tasmota. Toutes renvoient on: true / false / null.
//
// Home Assistant : entité switch.* (ou light.*, input_boolean.*), allumage par
// <domaine>/turn_on. Extinction par le script HA sécurisé (par défaut
// script.imprimante_3d_eteindre : refuse pendant une impression, attend que la
// buse refroidisse, coupe, notifie) ; sans script, <domaine>/turn_off direct.
// Le jeton vient du verrou empreinte (bio.js) : null tant qu'il n'est pas
// déverrouillé → la prise est « verrouillée ».
// PSU Control : POST /api/plugin/psucontrol {command: getPSUState|turnPSUOn|turnPSUOff}.
// Tasmota : GET /cm?cmnd=Power[%20On|%20Off] → {"POWER":"ON"}.

const HA_BACKUP_KEY = 'imprim-3d.ha';

export function haBackup() {
  try { return JSON.parse(localStorage.getItem(HA_BACKUP_KEY) || '{}'); } catch (e) { return {}; }
}
// Adresse copiée depuis le navigateur (…:8123/lovelace/0, /config/…) : seule
// l'origine compte, sinon /api/… répond 404.
export const haUrl = c => {
  let u = String(c.haUrl || haBackup().url || '').trim().replace(/\/+$/, '');
  if (u && !/^https?:\/\//i.test(u)) u = 'http://' + u;
  try {
    const x = new URL(u);
    if (/^\/(lovelace|dashboard|config|history|logbook|map|energy|profile|developer-tools|todo|media-browser|calendar|hassio)\b/.test(x.pathname)) return x.origin;
  } catch (e) { /* laissée telle quelle */ }
  return u;
};

const PLUG_DOMAINS = /^(switch|light|input_boolean)\./;
const PLUG_WORDS = /prise|imprim|printer|plug|ender|3d|octo|creality/i;
// Entités pouvant commander la prise, les plus probables d'abord.
export function plugCandidates(states) {
  return (states || []).filter(e => PLUG_DOMAINS.test(e.entity_id))
    .map(e => ({ id: e.entity_id, name: (e.attributes && e.attributes.friendly_name) || '', state: e.state }))
    .map(e => ({ ...e, score: (PLUG_WORDS.test(e.id + ' ' + e.name) ? 2 : 0) + (e.id.startsWith('switch.') ? 1 : 0) }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

async function getJson(url, opts, what) {
  let r;
  try { r = await fetch(url, { ...opts, signal: opts.signal || (AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined) }); } catch (e) { throw new Error(what + ' injoignable : téléphone sur le Wi-Fi de la maison ?'); }
  if (r.status === 401 || r.status === 403) throw new Error(what + ' : accès refusé (jeton / clé ?)');
  if (r.status === 404) throw new Error(what + ' : introuvable (entité ou plugin absent ?)');
  if (!r.ok) { const e = new Error(what + ' : HTTP ' + r.status); e.status = r.status; throw e; }
  const t = await r.text();
  try { return t ? JSON.parse(t) : null; } catch (e) { return null; }
}

// Allumage : 3 essais au plus. Une prise Zigbee manque parfois un ordre
// (« MAC_NO_ACK ») et Home Assistant répond alors HTTP 5xx. Jeton refusé,
// entité absente ou réseau coupé : erreur immédiate, réessayer n'y changerait rien.
// Sans risque de doublon : « turn_on » sur une prise déjà allumée ne fait rien.
const ON_TRIES = 3, ON_WAIT = 3000;
export async function retryOn(send, wait = ON_WAIT) {
  for (let n = 1; ; n++) {
    try { return await send(); } catch (e) {
      if (!(e.status >= 500)) throw e;
      if (n >= ON_TRIES) throw new Error(`la prise ne répond pas après ${ON_TRIES} essais : débranche-la 10 s puis réessaie — ${e.message}`);
      await new Promise(r => setTimeout(r, wait));
    }
  }
}

// cfg : réglages de l'app ; octo : client OctoPrint (pour PSU Control) ;
// getToken : jeton HA déverrouillé ou null.
export function makePlug(cfg, octo, getToken = () => null) {
  const type = cfg.plugType || '';
  if (type === 'ha') {
    const ent = String(cfg.plugEntity || '').trim();
    const url = haUrl(cfg);
    if (!ent || !url) return null;
    const token = getToken();
    if (!token) return { label: 'Home Assistant', locked: true };
    const dom = ent.split('.')[0];
    const script = String(cfg.plugOffScript ?? 'script.imprimante_3d_eteindre').trim();
    const h = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const st = async e => (await getJson(url + '/api/states/' + encodeURIComponent(e), { headers: h }, 'Home Assistant')) || {};
    const all = async () => (await getJson(url + '/api/states', { headers: h }, 'Home Assistant')) || [];
    // 404 sur l'état de la prise : adresse HA fausse, ou entité inexistante ?
    const explain404 = async () => {
      let r = null;
      try { r = await fetch(url + '/api/', { headers: h }); } catch (e) { /* injoignable */ }
      if (!r || r.status === 404 || !r.ok && r.status !== 401 && r.status !== 403) {
        return new Error(`l'adresse ${url} ne répond pas comme Home Assistant (⚙️ Réglages › Prise : mets juste http://IP:8123)`);
      }
      let c = [];
      try { c = plugCandidates(await all()).filter(x => x.score >= 2).slice(0, 3); } catch (e) { /* liste indisponible */ }
      const e = new Error(`l'entité « ${ent} » n'existe pas dans Home Assistant` +
        (c.length ? ` — peut-être : ${c.map(x => x.id).join(', ')}` : '') + ' (⚙️ Réglages › Prise › 🔍 Choisir)');
      e.candidates = c;
      return e;
    };
    const call = (svc, body) => getJson(url + '/api/services/' + svc, { method: 'POST', headers: h, body: JSON.stringify(body) }, 'Home Assistant');
    return {
      label: 'Home Assistant',
      safeOff: !!script,
      async state() {
        let j;
        try { j = await st(ent); } catch (e) {
          if (/introuvable/.test(e.message)) throw await explain404();
          throw e;
        }
        return j.state === 'on' ? true : j.state === 'off' ? false : null;
      },
      candidates: async () => plugCandidates(await all()),
      // true = le script d'extinction attend que la buse refroidisse.
      async pending() {
        if (!script) return false;
        try { return (await st(script)).state === 'on'; } catch (e) { return false; }
      },
      // Téléphone serveur OctoPrint (appli HA dessus) : batterie + charge
      // intelligente (packages/redmi_octoprint_charge.yaml). null si absent.
      async phone() {
        const bat = String(cfg.phoneBattery ?? 'sensor.redmi_octoprint_batterie').trim();
        if (!bat) return null;
        let j;
        try { j = await st(bat); } catch (e) { return null; }
        if (!j || !j.state) return null;
        const at = j.attributes || {};
        const num = e => st(e).then(x => parseFloat(x.state)).catch(() => NaN);
        const smart = await st('input_boolean.redmi_charge_intelligente').then(x => x.state).catch(() => '');
        const [lo, hi] = await Promise.all([num('input_number.redmi_charge_min'), num('input_number.redmi_charge_max')]);
        return { unavailable: /^(unavailable|unknown)$/.test(j.state), seen: Date.parse(j.last_updated || j.last_changed || '') || 0, level: parseFloat(j.state), charging: at.en_charge === true || at.en_charge === 'True', plug: at.prise, temp: parseFloat(at.temperature), smart, lo, hi };
      },
      setSmart: on => call('input_boolean/' + (on ? 'turn_on' : 'turn_off'), { entity_id: 'input_boolean.redmi_charge_intelligente' }),
      async set(on) {
        if (on) return retryOn(() => call(`${dom}/turn_on`, { entity_id: ent }));
        if (!script) return call(`${dom}/turn_off`, { entity_id: ent });
        return call('script/turn_on', { entity_id: script, variables: { source: 'appli Imprim 3D' } });
      },
    };
  }
  if (type === 'psu') {
    const op = octo();
    if (!op.ok) return null;
    return {
      label: 'PSU Control',
      async state() {
        const j = await op.json('/api/plugin/psucontrol', 'POST', { command: 'getPSUState' });
        return j && typeof j.isPSUOn === 'boolean' ? j.isPSUOn : null;
      },
      async set(on) { await op.json('/api/plugin/psucontrol', 'POST', { command: on ? 'turnPSUOn' : 'turnPSUOff' }); },
    };
  }
  if (type === 'tasmota') {
    const url = String(cfg.plugUrl || '').trim().replace(/\/+$/, '');
    if (!url) return null;
    const cmd = async c => {
      const j = await getJson(url + '/cm?cmnd=' + encodeURIComponent(c), {}, 'Prise Tasmota');
      const v = j && (j.POWER ?? j.POWER1);
      return v === 'ON' ? true : v === 'OFF' ? false : null;
    };
    return { label: 'Tasmota', state: () => cmd('Power'), async set(on) { await cmd(on ? 'Power On' : 'Power Off'); } };
  }
  return null;
}
