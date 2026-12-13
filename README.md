# Imprim 3D

Appli Android (Capacitor) + PWA : trouver un modèle 3D, le voir, le trancher
**dans le téléphone** pour une Creality Ender 3, puis l'envoyer à OctoPrint.

## Sources
| Source | Parcourir / chercher | Télécharger |
|---|---|---|
| Printables | ✅ sans compte (GraphQL public ; modèles payants / Club écartés) | ✅ (`getDownloadLink`) |
| Thingiverse | ✅ avec un **App Token** (⚙️ Réglages) | ✅ |
| MakerWorld | ✅ sans compte | ❌ compte Bambu exigé → fiche avec étapes : ouvrir le site, télécharger, puis *Importer le fichier téléchargé* (ou *Partager → Imprim 3D*) |
| Thangs | ✅ sans compte (recherche + thèmes ; abonnés/payants écartés) | ❌ compte Thangs exigé → même parcours que MakerWorld |
| 🌐 Tous | Printables + MakerWorld + Thangs (+ Thingiverse si jeton) en parallèle, résultats entremêlés, ⬇️ = téléchargement direct | |
| Lien collé / partagé (🔗 dans Modèles, ou 🔗 dans Mes fichiers : fichiers rangés directement dans la collection) | page Printables / Thingiverse / MakerWorld, ou lien vers un `.stl` / `.3mf` (direct, Dropbox, Google Drive, GitHub, lien sans extension : format détecté sur le contenu) | |

Modèles **gratuits uniquement**, défilement infini.

**Images** : dans 📂 Mes fichiers, appui sur l'image → plein écran, **vue 3D dynamique** par défaut
(rotation auto, rotation au doigt, zoom à deux doigts) ou image (zoom à deux doigts,
double appui, balayage ‹ ›) ; idem pour les photos des fiches modèles. Un fichier sans
image reçoit un rendu 3D automatique (`www/thumb.js`, mémorisé dans la bibliothèque).

**Atelier** : bouton ⛶ sur l'aperçu → même vue 3D plein écran, avec la pièce telle
qu'orientée / mise à l'échelle (rouge si elle dépasse du plateau).

**Favoris** : ☆ sur une vignette ou dans la fiche d'un modèle → 📂 Mes fichiers →
⭐ Favoris. Stockés dans `localStorage` (`imprim3d:favs`), donc inclus dans la
sauvegarde Home Assistant. Chaque favori garde la description (texte), les
photos et le lien du modèle : la fiche s'ouvre même si le site ne répond plus
(ajout depuis une vignette → fiche récupérée en arrière-plan ; mise à jour à
chaque ouverture). Un ZIP importé prend son README comme description.
**☑️ Sélectionner** : suppression de plusieurs favoris d'un coup, avec en option
les fichiers extraits de leurs ZIP.

**Recherches** : les 15 dernières recherches sont gardées (`cfg.searches`) et
proposées en puces 🕘 sous le champ (✕ pour en oublier une, « Tout effacer ») et
en saisie automatique. La dernière recherche (site, tri, mots) est reprise au
lancement (`cfg.browse`).

**ZIP** : un .zip (import, lien, partage Android, fichier d'un modèle) est ouvert
et ses .stl / .3mf sont extraits automatiquement dans Mes fichiers (sous-dossiers
et ZIP imbriqués compris, `__MACOSX` ignoré ; un .3mf, qui est aussi un ZIP, est
reconnu et gardé tel quel). Dans ⭐ Favoris : **📦 Importer un ZIP** en fait un
favori (vignette = rendu 3D du premier fichier) ; **📦** sur un favori lui
rattache le ZIP téléchargé depuis le site. « 📂 N fichiers » ouvre la liste des
fichiers extraits de ce favori. Dans 📂 Fichiers, les fichiers d'une même archive sont **regroupés** sous un bloc dépliable 📦 (vignettes, nombre, taille, 🗑️ tout le groupe). Si l'archive contient plusieurs fichiers, une
liste (cases à cocher, vignette 3D, dossier, taille) permet de choisir ceux à
importer ; tous sont cochés par défaut, « Aucun / Tout » inverse la sélection.

Fichiers acceptés : STL (binaire/ASCII) et 3MF (objets, composants, fichiers
d'objets séparés Bambu/Prusa, transformations). Un 3MF à plusieurs objets
propose « Tous » ou un objet seul.

## Tranchage
CuraEngine compilé en WebAssembly (`cura-wasm` 1.5.2, vendoré dans
`www/vendor/cura-wasm.es.js`) + définition `creality_ender3` extraite de
`cura-wasm-definitions` (`www/vendor/ender3.def.json`).

⚠️ **Deux pièges vérifiés** (voir `www/slicer-settings.js`) :
1. CuraEngine en ligne de commande **n'évalue pas les formules** des
   définitions Cura : changer `infill_sparse_density` seul ne change rien. Tous
   les réglages dérivés sont calculés dans `curaSettings()`.
2. Les réglages « maille » (remplissage, parois, supports) doivent aussi être
   passés à l'extrudeur (`-e0`), et **`-e0` reste actif pour les `-s` qui
   suivent** : tous les globaux d'abord, puis tous les `-e0`.

La pièce est centrée en X/Y et posée sur Z=0 avant tranchage (`mesh.prepare`) :
CuraEngine place l'origine du maillage au centre du plateau.

## Taille du modèle
Dans l'atelier : curseur d'échelle (10–400 %), **cotes X / Y / Z en mm** (axes du
plateau, après rotation) et **⤢ Taille max** (remplit le plateau, 2 mm de marge
par côté, Z ≤ 250). 🔗 *Garder les proportions* coché : une cote change les trois ;
décoché : seule cette cote change (pièce étirée). L'échelle est gardée par axe du
modèle (`prepare(tris, { scale: [sx, sy, sz] })`) ; `modelAxis()` retrouve l'axe
du modèle qui tombe sur l'axe du plateau voulu, donc l'étirement suit les rotations.

## Lithophane
📂 Mes fichiers → **🖼️ Lithophane** : photo → aperçu à contre-jour → STL rangé
dans la collection → atelier réglé pour (fin 0,12 mm, 100 %, bordure ; les
réglages habituels reviennent à la fermeture). Code : `www/lithophane.js`.

- **Épaisseur** : modèle de translucidité du plugin ImageReader de **Cura**
  (LGPL-3.0, réécrit en JS) — loi de Beer-Lambert, transmission 50 % par mm
  (PLA blanc), luminance sRGB linéarisée. Blanc = épaisseur mini, noir = maxi.
- **Options** (inspirées de 3dp.rocks/lithophane) : plat ou courbe (arc 30–300°),
  cadre, négatif, miroir, lissage, impression debout (conseillé), détail
  0,15–0,35 mm/pixel.
- Maillage fermé : dessus en grille, dessous en bandes (sans jonction en T),
  orientation des faces vérifiée par le volume signé.

## OctoPrint
Adresse à saisir dans ⚙️ Réglages (`http://IP-du-serveur:5000`). Clé API : bouton **Demander
une clé** (plugin Application Keys, à accepter dans l'interface OctoPrint) ou
collée à la main. Envoi `POST /api/files/local` (multipart, `print=true` pour
lancer). En APK, fetch passe par CapacitorHttp : HTTP en clair autorisé
(`network_security_config.xml`), pas de CORS.

## Catégories
Sélecteur « 🗂️ catégorie » sous les tris (hors recherche) :
- **Printables** : catégories du site (`categories` GraphQL, 14 principales traduites + sous-catégories,
  filtre `morePrints(categoryId)`).
- **Thingiverse** : catégories de l'API (`/categories`, `/categories/{slug}/things`, jeton).
- **Thangs** : 32 thèmes (recherches par mots-clés).
- MakerWorld : pas de catégories lisibles (site derrière Cloudflare).

**Thingiverse** : fin 2026, `api.thingiverse.com` répond souvent par la page anti-robot Cloudflare,
jeton ou pas → bouton « 🌐 Chercher sur Thingiverse » (site), fichier récupéré par Partager → Imprim 3D.

## Échelle, rotation, mise sur le plateau
Dans l'atelier, **🔄 Rotation** et **📏 Échelle & taille** sont des menus dépliants **fermés par
défaut** ; leur titre résume les valeurs (angles, %, cotes).
**🧩 Copies** (− / ＋ / max) : N exemplaires en grille sur le plateau, 5 mm d'écart, plafonné à ce
qui tient ; l'aperçu, le plein écran et le tranchage prennent toutes les copies (G-code `_xN`).
**🔄 Rotation auto des copies** (case, active par défaut) : si l'orientation actuelle ne loge pas
le nombre demandé, la pièce est tournée sur le plateau (angles 0-175°, pas de 5°) vers le plus petit
angle qui le permet ; « max » vise la meilleure orientation. **Placement mixte** : au-delà de la
grille uniforme, k rangées (ou colonnes) dans le sens normal + la bande restante en copies tournées
de 90° (toutes les découpes essayées) ; ex. 70×40 mm : 8 → 10 copies, 40×30 mm : 24 → 28.
Curseur (1 % → maximum du plateau) et **champ libre en %** (ex. 500 %) ; cotes
X/Y/Z en mm. **Rotation sur le plateau** (axe vertical) : curseur ±180°, angle
libre, ↺/↻ 15°, en plus des ↻ 90° X/Y/Z et de « À plat ».
La pièce est **toujours posée et centrée**, et **forcée dans le volume
d'impression** (plateau − 4 mm pour la jupe, 250 mm de haut) : si elle dépasse
(chargement, rotation, échelle, cotes), elle est réduite d'office, proportions
gardées ; le maximum possible est affiché.

## Nivellement du plateau
Sonde BLTouch, maillage bilinéaire 5×5 (firmware ~/ender3-marlin). D'après la doc
Marlin (G29 bilinéaire, M420) : à chaque impression, `M420 S1 Z10` après `G28`
(maillage enregistré, correction fondue sur 10 mm) ; **G29 complet + M500**
inséré automatiquement au lancement quand il est dû : premier maillage, puis tous
les 7 jours ou 10 impressions (réglable, ou « avant chaque impression » /
« jamais »). Cura chauffe le plateau (M190) avant le G-code de démarrage, donc
le maillage se fait plateau chaud. Bouton **🧭 Niveler le plateau** : M190 S60,
M48 (répétabilité de la sonde, terminal OctoPrint), G29, M500. L'offset Z reste
à régler une fois (assistant d'offset Z de l'imprimante + M500).

## Prise de l'imprimante
⚙️ Réglages → 🔌 Prise de l'imprimante (`www/plug.js`), puis bouton **⏻** en tête
de 🖨️ Imprimante (visible même si l'imprimante est éteinte) :
- **Home Assistant** (par défaut, `switch.prise_imprimante_3d`) : entité `switch.…` (ou `light.…` / `input_boolean.…`).
  Allumage `turn_on` ; extinction par le script HA **`script.imprimante_3d_eteindre`**
  (réglable, vide = `turn_off` direct) : refuse pendant une impression, attend
  buse < 50 °C, revérifie, coupe, notifie Telegram (package `octoprint.yaml` de
  la config HA, avec l'extinction auto 10 min après une impression ou 1 h
  allumée sans impression).
- **OctoPrint — PSU Control** : `POST /api/plugin/psucontrol` (`getPSUState`,
  `turnPSUOn`, `turnPSUOff`).
- **Tasmota** : `GET /cm?cmnd=Power On|Off`.

### Verrou empreinte (Home Assistant, `www/bio.js`)
Actif par défaut. Empreinte pour déverrouiller la prise (oubli après 5 min ou
dès que l'appli passe en arrière-plan) et à chaque allumage / extinction
(sauf dans les 30 s qui suivent le déverrouillage).
- **APK** : `@capgo/capacitor-native-biometric`, jeton rangé dans le Keystore
  Android (`AccessControl.BIOMETRY_ANY`, empreinte à chaque lecture) ; retiré
  des réglages, donc absent de localStorage et de la sauvegarde. Au premier
  déverrouillage, le jeton des réglages (v1.12) ou de la sauvegarde y est copié.
- **PWA** : WebAuthn (authentificateur du téléphone, `userVerification:
  required`, bit UV contrôlé). Verrou local seulement : le jeton reste dans le
  stockage du navigateur.
- Retirer le verrou demande l'empreinte (sauf capteur absent).
- Limite : le jeton de la **sauvegarde automatique** (`imprim-3d.ha`) reste en
  clair, la sauvegarde en a besoin sans interaction. Pour un vrai cloisonnement,
  saisir dans 🔌 Prise un jeton distinct de celui de la sauvegarde.

Caméra (onglet 🖨️) affichée et interrogée **seulement pendant une impression
ou une pause** (idem sur le dashboard HA).

Après l'allumage, OctoPrint est connecté à l'imprimante (~15 s plus tard ;
Home Assistant retente à +45 s).

## Build
APK construit et publié par GitHub Actions à chaque push sur `master`
(clé de signature en secrets `ANDROID_KEYSTORE_B64` / `ANDROID_KEYSTORE_PASSWORD`,
clé locale dans `~/app-kit/keys/imprim-3d.*`). Version : `package.json`,
`www/version.json`, `window.APP_VERSION` (index.html), `versionName`/`versionCode`
(android/app/build.gradle), `CACHE` (www/sw.js).

Icônes : `python3 tools_gen_icon.py --android`.
