// Prise commandée de l'imprimante : Home Assistant, plugin OctoPrint
// « PSU Control » ou prise Tasmota. Toutes renvoient on: true / false / null.
//
// Home Assistant : entité switch.* (ou light.*, input_boolean.*), services
// <domaine>/turn_on et turn_off ; adresse et jeton repris de la sauvegarde
// automatique (clé « imprim-3d.ha ») s'ils ne sont pas saisis ici.
// PSU Control : POST /api/plugin/psucontrol {command: getPSUState|turnPSUOn|turnPSUOff}.
// Tasmota : GET /cm?cmnd=Power[%20On|%20Off] → {"POWER":"ON"}.

const HA_BACKUP_KEY = 'imprim-3d.ha';

function haConf(c) {
  let b = {};
  try { b = JSON.parse(localStorage.getItem(HA_BACKUP_KEY) || '{}'); } catch (e) { /* rien */ }
  return { url: String(c.haUrl || b.url || '').trim().replace(/\/+$/, ''), token: String(c.haToken || b.token || '').trim() };
}

async function getJson(url, opts, what) {
  let r;
  try { r = await fetch(url, opts); } catch (e) { throw new Error(what + ' injoignable : téléphone sur le Wi-Fi de la maison ?'); }
  if (r.status === 401 || r.status === 403) throw new Error(what + ' : accès refusé (jeton / clé ?)');
  if (r.status === 404) throw new Error(what + ' : introuvable (entité ou plugin absent ?)');
  if (!r.ok) throw new Error(what + ' : HTTP ' + r.status);
  const t = await r.text();
  try { return t ? JSON.parse(t) : null; } catch (e) { return null; }
}

// cfg : réglages de l'app ; octo : client OctoPrint (pour PSU Control).
export function makePlug(cfg, octo) {
  const type = cfg.plugType || '';
  if (type === 'ha') {
    const ent = String(cfg.plugEntity || '').trim();
    const { url, token } = haConf(cfg);
    if (!ent || !url || !token) return null;
    const dom = ent.split('.')[0];
    const h = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    return {
      label: 'Home Assistant',
      async state() {
        const j = await getJson(url + '/api/states/' + encodeURIComponent(ent), { headers: h }, 'Home Assistant');
        return j && j.state === 'on' ? true : j && j.state === 'off' ? false : null;
      },
      async set(on) {
        await getJson(url + `/api/services/${dom}/turn_${on ? 'on' : 'off'}`, { method: 'POST', headers: h, body: JSON.stringify({ entity_id: ent }) }, 'Home Assistant');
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
