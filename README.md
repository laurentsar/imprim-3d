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
fichiers extraits de ce favori. Si l'archive contient plusieurs fichiers, une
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
Adresse par défaut `http://192.168.1.91:5000`. Clé API : bouton **Demander
une clé** (plugin Application Keys, à accepter dans l'interface OctoPrint) ou
collée à la main. Envoi `POST /api/files/local` (multipart, `print=true` pour
lancer). En APK, fetch passe par CapacitorHttp : HTTP en clair autorisé
(`network_security_config.xml`), pas de CORS.

## Build
APK construit et publié par GitHub Actions à chaque push sur `master`
(clé de signature en secrets `ANDROID_KEYSTORE_B64` / `ANDROID_KEYSTORE_PASSWORD`,
clé locale dans `~/app-kit/keys/imprim-3d.*`). Version : `package.json`,
`www/version.json`, `window.APP_VERSION` (index.html), `versionName`/`versionCode`
(android/app/build.gradle), `CACHE` (www/sw.js).

Icônes : `python3 tools_gen_icon.py --android`.
