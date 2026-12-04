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
export const haUrl = c => String(c.haUrl || haBackup().url || '').trim().replace(/\/+$/, '');

async function getJson(url, opts, what) {
  let r;
  try { r = await fetch(url, { ...opts, signal: opts.signal || (AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined) }); } catch (e) { throw new Error(what + ' injoignable : téléphone sur le Wi-Fi de la maison ?'); }
  if (r.status === 401 || r.status === 403) throw new Error(what + ' : accès refusé (jeton / clé ?)');
  if (r.status === 404) throw new Error(what + ' : introuvable (entité ou plugin absent ?)');
  if (!r.ok) throw new Error(what + ' : HTTP ' + r.status);
  const t = await r.text();
  try { return t ? JSON.parse(t) : null; } catch (e) { return null; }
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
    const call = (svc, body) => getJson(url + '/api/services/' + svc, { method: 'POST', headers: h, body: JSON.stringify(body) }, 'Home Assistant');
    return {
      label: 'Home Assistant',
      safeOff: !!script,
      async state() {
        const j = await st(ent);
        return j.state === 'on' ? true : j.state === 'off' ? false : null;
      },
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
        return { level: parseFloat(j.state), charging: at.en_charge === true || at.en_charge === 'True', plug: at.prise, temp: parseFloat(at.temperature), smart, lo, hi };
      },
      setSmart: on => call('input_boolean/' + (on ? 'turn_on' : 'turn_off'), { entity_id: 'input_boolean.redmi_charge_intelligente' }),
      async set(on) {
        if (on) return call(`${dom}/turn_on`, { entity_id: ent });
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
