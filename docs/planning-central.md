# Planning central

## Suivi des pièces

La lecture requiert la capacité de consultation du planning dans la base et la société actives. Les deux réponses indiquent `Cache-Control: no-store`.

| Lecture | Paramètres | Résultat |
|---|---|---|
| `GET /api/v1/planning/v2/pieces` | `q` de 2 à 100 caractères, `page` de 1 à 5 000 | Jusqu’à 20 lignes en cours, indicateur `more` pour la page suivante |
| `GET /api/v1/planning/v2/pieces/:lineId` | Identifiant de ligne, `ofId` facultatif | Ligne, OF associés et OF sélectionné, opérations, matière, stock, départs, échéances et heure de vérification |

Le détail vérifie le rattachement de l’OF à la ligne avant de charger ses opérations. Une ligne soldée ou un OF étranger à la sélection renvoie `404 PIECE_NO_LONGER_OPEN`. Relancer la recherche. Les détails proviennent d’une même transaction en lecture seule avec isolation `REPEATABLE READ`.

Les droits Commandes clients, Stock et Livraisons déterminent séparément les références visibles. Une référence masquée ne prouve pas l’absence du document. La consultation n’engage ni créneau ni réservation. Un lot rangé sur une piste reste distinct d’une sortie expédiée.

## États machines C-Pulse

Le planning appelle `GET /api/v1/planning/v2/machine-signals` dans le contexte authentifié de l’entreprise et de la base. Pour l’activer, configurez `CERP_CPULSE_ENABLED=true` sur l’API de l’environnement retenu. Vérifiez la santé du [relais officiel C-Pulse](https://c-pulse.croix-rousse-precision.fr/api/cpulse-relay/health) et les associations par UUID de machines pour cette base dans C-Pulse.

L’API utilise exclusivement le GET de parc officiel en HTTPS. Le relais revérifie la session, l’entreprise et le droit de lecture des machines. Les états et l’heure sont transmis sans le texte des alarmes ou le programme CN. Une erreur ou une absence de droit rend le signal indisponible. Ce flux n’ajuste ni les créneaux ni les pointages.

## Identité des pièces sur la grille

Le snapshot du planning transmet `planReference`, `pieceIndex` et `pieceDesignation`. Il privilégie l’identité figée dans le dossier OF, puis la version technique rattachée pour le plan et l’indice et la pièce technique pour la désignation. Le champ `revision` reste l’identifiant technique de version. Les informations d’affichage n’entrent pas dans la version de concurrence d’une tâche.

## OF complet et prévisions d’approvisionnement — 2.0.70 / #1835

`POST /planning/v2/ofs/:ofId/auto-plan` reçoit `earliestStart` et `autoAssign`. Il relit la route et les programmations liées, génère une simulation versionnée et conserve les créneaux engagés par `preserveCommitted`. Il renvoie l’intention et les tâches complètes pour l’aperçu. Une programmation partagée peut réserver son propre créneau. Les opérations et programmations exclusives des autres OF restent inchangées. Le calcul vérifie les engagements concurrents et refuse une programmation qui finirait après le début d’une opération dépendante déjà engagée. Les aperçus d’OF antérieurs à cette règle doivent être recalculés. La validation canonique séparée reste nécessaire ; la limite de 100 opérations ne produit jamais un OF partiellement demandé.

`GET/POST /planning/v2/ofs/:ofId/preparation` lit et conserve les dates et choix fournisseur. Le POST attend `expectedVersion`, `idempotencyKey` et des entrées `{key,due,supplierId,catalogueId}`. Les quantités, articles et liens OF proviennent du serveur. La permission Planning autorise les dates ; les droits Achats restent nécessaires aux brouillons. Les prix ne sont pas renvoyés par ce contrat. Les écritures utilisent les verrous et l’idempotence du parcours d’approvisionnement, sans événement de planning.

Les hypothèses sont conservées sous `technical_preparation.planning_supply`, avec identité technique et révision OF ; elles expirent si la définition change. Le planning utilise la disponibilité matière prévue et, pour une prestation sans fait réel de départ/retour, un retour estimé manuel lorsque la projection fournisseur n’est pas disponible. Les conflits `PROCUREMENT_FORECAST` sont non bloquants et ne transforment pas une estimation en stock réel. Les gardes de démarrage, de réception et de qualité sont conservées. Les besoins incomplets sont présentés comme non bloquants dans la préparation technique.

Les brouillons emploient le service canonique de commandes, les quantités manquantes, minima et unités applicables et les liaisons OF/besoins/prestations. Sans fournisseur ou unité exploitable, le besoin est conservé à compléter. Les achats libres attendus et les barres à vérifier imposent un rapprochement avant une nouvelle création. Les lignes globales de prestation sans origine connue sont marquées prévisionnelles ; leur remplacement ultérieur par les origines réelles est transactionnel, audité et annule les anciennes lignes sans supprimer leurs preuves. Les commandes déjà confirmées ne sont pas remplacées. Aucune migration de schéma n’est nécessaire. La livraison est autorisée sans tests et sans planifier de données atelier.

L’apprentissage des durées (#965) est décrit dans [le runbook dédié](duration-learning-965.md) :
mesures validées, correction, reprise d’historique et activation `LEARN`.

La pagination, la simulation globale et le protocole de mesure à grande échelle
sont décrits dans [Performance du planning P10](planning-performance-970.md).

L’API `/planning/v2` lit les opérations canoniques, conserve les commandes avec pièce brouillon et propose des créneaux avant validation. Les commandes de simulation/application sont transactionnelles, versionnées, idempotentes et soumises aux droits existants. Un pointage ou une modification de ressource invalide un aperçu devenu ancien.

Depuis #721, les ressources machines affichent uniquement leur nom dans les lignes et les sélecteurs du planning central. Le code et l’identifiant machine restent conservés dans le référentiel ; les affectations et capacités utilisent toujours les mêmes identifiants.

Le calcul reprend l’ordre des phases de gamme en l’absence de dépendance explicite. Il choisit une machine qualifiée selon priorité, échéance, ancienneté puis identifiant stable. Machines et postes liés partagent la capacité. Les absences et événements de maintenance sont soustraits aux calendriers. Une affectation de calendrier explicite prime ; à défaut, le calendrier atelier sélectionné est repris, puis l’unique calendrier actif éventuel. Aucun horaire n’est inventé lorsqu’il manque.

## Complément local #1834 — postes réutilisables et erreurs explicites

Ce complément n’est pas déployé. `GET/PUT /api/v1/admin/onboarding/workstations` utilisent l’authentification et `requireErpConfiguration`, et refusent le profil commercial. Le PUT attend `expected_updated_at` (texte serveur ou null), `postes` (types DECOUPE/CONTROLE/EMBALLAGE/LAVAGE/ASSEMBLAGE/AUTRE vers UUID ou null) et `programmer_user_ids` (utilisateurs actifs habilités). Le GET renvoie les choix résolus, leur version, le catalogue et les problèmes. Une version périmée produit `409 WORKSTATION_CONFIGURATION_CHANGED`. Aucun compte, poste ou créneau n’est créé par cette commande. Le catalogue de postes conserve ses commandes existantes.

Le paramètre `erp_settings.production.workstation_defaults` choisit les postes habituels. Une affectation explicite d’OF prime, y compris si elle est devenue invalide : elle doit être corrigée. Sans choix enregistré pour un type, un unique poste autonome actif de code canonique exact assure la compatibilité avec les catalogues existants. Une valeur null interdit ce repli. Les nouvelles opérations reprennent les postes habituels ; les opérations existantes sont résolues en lecture, sans réécrire leur définition figée. Les opérations manuelles acceptent leur poste autonome même avec une famille technique DECOUPE ; les opérations d’usinage restent qualifiées par machine/famille.

Dans la fiche de préparation d’un OF, une phase de type Autre qui demande une ressource peut être affectée explicitement à un poste autonome actif, comme une fraiseuse conventionnelle enregistrée comme poste de travail. Les phases d’assemblage et de montage proposent leurs postes compatibles. Le montage peut utiliser le même établi que l’assemblage. Le choix reste lié à cet OF, à son indice et au type de la phase. Le configurateur ERP gère les postes habituels.

Les tâches exposent `resourceIssues: [{code,message,actionPath}]`. Les codes `WORKSTATION_NOT_CONFIGURED`, `MACHINE_QUALIFICATION_MISSING` et `RESOURCE_CALENDAR_MISSING` sont repris dans la simulation, et les erreurs de prérequis nomment l’opération amont et sa cause. Le frontend les montre avant le calcul et ouvre le configurateur ou la fiche OF. La simulation et l’enregistrement du paramétrage n’engagent rien.

La commande de programmation existante accepte `progress_percent` parmi 0/25/50/75/100. Les paliers sont monotones et protégés par la version de tâche. 100 exige DONE et la référence du programme ; un dossier figé accepte la progression de la tâche prévue sans changement de responsable/charge. Le planning expose `progressPercent`, réduit l’estimation restante et distingue cet avancement du temps réellement pointé. Les opérations physiques gardent les déclarations canoniques de pièces, rebuts et transferts ; aucun palier ne crée de stock.

Avant déploiement de l’API, appliquer le patch **exact** `20261105_programming_progress_1834.sql` par le runner canonique après préflight/sauvegarde/validation humaine. Il ajoute la colonne et ses contraintes ; un trigger conserve la compatibilité des anciens clients qui terminent sans pourcentage. Les scripts support `verify` et `rollback` accompagnent le patch ; le rollback refuse toute progression partielle. Aucun de ces scripts n’a été appliqué aux bases atelier durant ce chantier. La recette PostgreSQL dédiée `workstation-resources.postgres.test.ts` exige l’URL, le nom de base, le rôle et le répertoire du cluster jetable attendus.

Cette publication couvre les vues et la planification validée. Les écritures de couverture future, les modifications des réceptions/contrôles qualité et l’apprentissage continu restent hors de ce lot. La réponse indique `coverageAvailable: false` et ne publie pas une projection inachevée. Le moteur statistique pur reste testé mais non raccordé aux observations canoniques. Ne pas activer `EXECUTE` ou `LEARN` pour cette livraison.

## Mise en service et récupération

Avant migration : sauvegarde locale atelier, intégrité du dump, lecture des scripts `db/patches/support/20260906_planning*.preflight.sql` et contrôle de la base sélectionnée. Appliquer les trois patches dans l’ordre central, batch_constraints, resource_invalidation avec `node scripts/db-patches.js up --only <nom-exact.sql>` (d’abord `--dry-run`). Le runner vérifie les empreintes immuables, conserve le verrou et enregistre chaque patch avec son empreinte dans la même transaction ; exécuter ensuite les scripts `verify.sql`. Ne pas appliquer les autres patches en attente dans cette fenêtre. L’activation reste `OBSERVE` par défaut. Après déploiement et contrôle authentifié de la nouvelle API, progresser vers `READ`, `SIMULATE`, puis `COMMIT`.

Récupération : revenir à `OBSERVE` et redéployer les deux artefacts précédents identifiés par SHA. Les créneaux canoniques et les métadonnées sont conservés. Aucun retour arrière SQL destructif n’est requis. Une restauration complète de données reste une opération distincte à autoriser.

## Validation

Le retrait `POST /planning/v2/unplan` exige le droit de planifier, une clé d’idempotence, la révision attendue et les versions des opérations. Il archive les événements canoniques dans une transaction commune, conserve les OF et leurs quantités, refuse les créneaux commencés ou verrouillés, invalide les prévisions concernées et conserve la trace des dates retirées. Retirer un créneau ne fait jamais avancer le statut d’un OF ni son workflow commercial. La programmation par version revient elle aussi dans la file ; les programmations historiques restent gérées par leur parcours existant.

La conversion d’une révision préparatoire depuis un devis type explicitement les paramètres texte et entier utilisés par `concat` et `lpad`, afin d’éviter les erreurs PostgreSQL `42P08` lors de l’officialisation de la pièce brouillon.

La recette isolée prépare désormais explicitement le dossier de démonstration du workbench avec ses décisions métier. Ce complément est limité au serveur PostgreSQL jetable SOL-05 et restaure les indicateurs d’activation après le scénario. Les bases atelier ne sont jamais utilisées par ce script.

La recette de conversion devis → commande a exposé une différence du champ historique `pieces_techniques.en_fabrication` : entier sur l’atelier, booléen sur certaines installations. Les deux créations de dossier depuis une commande transmettent désormais `0` en paramètre PostgreSQL, typé par la colonne cible, pour représenter « pas en fabrication » dans les deux schémas sans les modifier.

Le contrôle de release a détecté les avis [fast-uri](https://github.com/advisories/GHSA-5jgf-p345-68v8) et, côté frontend, [Browserslist](https://github.com/advisories/GHSA-c83g-rgw3-j3cx). Les résolutions transitives utilisent respectivement 3.1.6 et 4.28.7, avec verrouillage pnpm ; le seuil de sécurité du contrôle reste inchangé.

Tests du calendrier civil, du choix qualifié, des dépendances, de la capacité partagée, de l’idempotence, de la concurrence et de la conservation des engagements. La recette PostgreSQL locale utilise uniquement une instance jetable explicitement identifiée ; le contrôle de release complet reste exigé avant publication.
