# Database Patches

## Habitudes et journées de travail

Appliquer [20270101_hr_workday_benefits.sql](../db/patches/20270101_hr_workday_benefits.sql) avant la nouvelle API sur chaque base métier concernée. Le patch transactionnel ajoute quatre tables vides. Aucun recalcul des journées, contrats et exports existants.

| Table | Clé et usage |
|---|---|
| `hr_work_defaults` | Salarié et date d’effet. Mode de déplacement et droit aux tickets. |
| `hr_private_day_notes` | Salarié, auteur et date. Note visible uniquement par son auteur dans son dossier. |
| `hr_day_allowances` | Journée. Choix et compteurs retenus au moment de la décision. |
| `hr_day_decisions` | Demande. Réponse et état antérieur, en insertion et lecture pour le rôle applicatif. |

Contrôler la présence des tables référencées, le rôle `cerp_app` et le registre des patchs avec le mode de simulation habituel. Les index des clés primaires couvrent la lecture des profils par salarié et date, des notes par auteur, des compteurs par journée et des décisions par demande. Les clés étrangères prennent des verrous brefs sur les tables référencées. Le délai de verrouillage est de 3 secondes et la limite par instruction de 15 secondes. Si une transaction longue bloque le patch, en vérifier la cause et reprendre après libération des verrous.

Après application, contrôler l’entrée du registre et les droits des quatre tables. Vérifier la consultation de son relevé, une demande de correction et sa décision avec des comptes de recette habilités. Les notes ne doivent apparaître ni dans les validations ni dans les exports. Inclure les nouvelles tables dans le périmètre de sauvegarde, avec les mêmes restrictions que les autres données RH.

En cas d’échec avant validation de la transaction, vérifier l’absence de création partielle. Pour un retour applicatif après validation, suspendre les corrections RH et conserver les quatre tables et les décisions. L’ancienne API ne sait pas présenter tous les nouveaux champs. Vérifier la compatibilité des demandes en attente avant réouverture. Toute restauration de données suit le circuit de reprise de la base concernée.

### Lectures et écritures des heures

Sous `/api/v1/time-clock`, les accès `GET /me/statement?month=AAAA-MM`, `GET /me/day-note?date=AAAA-MM-JJ` et `PUT /me/day-note` utilisent le salarié rattaché au compte connecté. La lecture et la mise à jour des habitudes via `/admin/employees/:id/work-defaults` exigent les droits RH correspondants. Une nouvelle date d’effet est contrôlée par rapport aux périodes clôturées.

Le décompte automatique s’appuie sur les plages fermées et les demi-journées travaillées, en heure de Paris. Les choix du profil servent de valeurs initiales. Une décision validée conserve ses compteurs. Une demande de rectification conserve les pointages source et n’écrase pas les anciens exports.

## Conditionnement et accusés Brother · 31 décembre 2026

Le fichier [20261230_packaging_brother_receipts.sql](../db/patches/20261230_packaging_brother_receipts.sql) s’applique avant le démarrage de la nouvelle API. Les deux tables nouvelles sont vides à la création. Il n’y a ni reprise d’historique ni modification des intentions d’impression existantes. Une ancienne intention ne prouve aucun envoi à une imprimante.

- `packaging_brother_requests` conserve le modèle autorisé, le premier colis et le nombre d’étiquettes associés à une seule intention de conditionnement. La clé primaire interdit un second envoi déclaré sur la même intention. L’index `packaging_brother_last` sert la lecture du dernier envoi par conditionnement.
- `packaging_brother_receipts` accepte au plus un accusé par demande. Le compteur rend compte du retour de la passerelle. Une absence d’accusé laisse l’issue inconnue. Vérifier la file et le papier avant de demander une réimpression.
- Le rôle `cerp_app` reçoit uniquement la lecture et l’insertion. Les deux déclencheurs refusent la réécriture. Les clés étrangères utilisent `ON DELETE RESTRICT`.

### Application et reprise

1. Vérifier la cible, la sauvegarde restaurable, le rôle applicatif, les tables `finished_packaging_print_intents` et `finished_lot_packaging` et la fonction `prevent_material_debit_rewrite()`. Lancer le contrôle préalable du gestionnaire de patchs. Arrêter en cas de divergence.
2. Appliquer le patch transactionnel via le circuit habituel. La création des clés étrangères peut attendre les transactions sur les tables référencées. Le délai de verrouillage est de 3 secondes et le délai par instruction de 12 secondes. Les index portent sur les tables neuves. En cas de conflit, vérifier l’annulation de la transaction avant de réessayer pendant un créneau disponible.
3. Vérifier les sommes de contrôle, le statut du patch, l’index, les privilèges et les déclencheurs. Un deuxième passage du gestionnaire doit retrouver le patch déjà appliqué. Le SQL lui-même ne doit pas être rejoué manuellement. Tester le PDF indépendamment du chemin Brother puis la relecture d’un accusé en environnement isolé.
4. Si l’application doit revenir à la version précédente, remettre les versions Web et API compatibles en conservant les deux tables, l’index, les contraintes et leur historique. Les anciens lecteurs ignorent ces données supplémentaires. Éviter toute nouvelle émission automatique après un retour incertain.

## MES et préparation technique · 3.0.10

Les dix fichiers suivants s’appliquent après `20261228_legacy_assembly_component_requirements.sql`, livré en 3.0.9. Utiliser le lanceur et le registre de chaque base. Les contrôles `support/*.preflight.sql` et `support/*.verify.sql` accompagnent chaque migration. Ne jamais modifier les empreintes des scripts appliqués.

| Scripts | Effet et points à contrôler |
| --- | --- |
| `20261228_material_bar_numbers` | Séries matière et compteur par lot physique. Reprise des anciennes barres en conservant les identifiants, les liens, le numéro du lot et les références d’origine. Contrôler les collisions, les préfixes, les barres sorties, les numéros déjà attribués, les compteurs et les index. La reprise sérialise les écritures de stock. |
| `20261228_material_dimensions_mm` | Conversion de dix colonnes d’articles matière en numérique, en une réécriture de table. Contrôler le volume et l’espace disponible pour le tas, les index et le journal. Prévoir un créneau sans écriture sur ce périmètre. Trois décimales au plus, sans arrondi silencieux. |
| `20261228_tablet_operator_home` | Affectation facultative de l’accueil sur une tablette appairée. NULL conserve le parcours existant. |
| `20261228_technical_preparation`, `20261228_technical_preparation_check`, `20261228_technical_preparation_finish` | Préparation de gamme, rendement, article sous-traité et consignes de finition. Contraintes validées séparément. Préserver les données historiques et les versions émises. |
| `20261228_workbench_study_time` | Part d’étude des heures déjà planifiées. Les anciennes tâches conservent une ventilation inconnue. |
| `20261228_workshop_rate_precision`, `20261228_workshop_rate_precision_check` | Les taux de phase conservent jusqu’à quatre décimales. Verrou exclusif sur la modification de métadonnées, validation des valeurs dans une seconde transaction. |
| `20261229_tool_movement_context` | Contexte du mouvement d’outil, sans dupliquer les quantités. Ne pas importer le catalogue réservé à Test. |

Avant chaque cible, relever les écarts du registre, les volumes, les sessions longues, les verrous et le point de reprise de la base et des documents. Contrôler les dix empreintes sur le commit livré, le résultat de chaque vérification et le registre après exécution. Sur expiration du délai de verrou ou de traitement, ne pas forcer de session ni augmenter aveuglément le délai. Identifier la contention et reprendre par le lanceur depuis la dernière transaction enregistrée.

Pour le retour arrière, garder les versions 3.0.9 et les sauvegardes hors dépôt. Les clients précédents ignorent les champs optionnels. Les modifications de précision et les nouveaux suffixes de barre imposent en revanche de contrôler les lecteurs précédents avant tout retour applicatif. Une fois des mesures fractionnaires ou des écritures de stock créées, interdire les conversions destructrices et la renumérotation. En cas d’incompatibilité, suspendre les écritures, conserver le journal des transactions intervenues et privilégier une correction compatible. Une restauration coordonnée depuis le point vérifié doit traiter le risque de perte de ces écritures et les fichiers associés selon le runbook SOL-06.

Les numéros de BL et de réception fournisseur utilisent l’année de création en Europe/Paris et les deux séquences existantes, sans remise à zéro annuelle. Garder les références antérieures en lecture. La configuration exceptionnelle de reprise commerciale ne doit être activée que dans son parcours dédié. La livraison MES ne l’active pas et ne change aucun compteur fiscal.


## Besoins composants des anciens OF de montage

Appliquer `20261228_legacy_assembly_component_requirements.sql` avec le lanceur de livraison, sur sauvegardes restaurables. Le script reprend les commandes fermes fabriquées à la commande dont le lot de génération est dépourvu de besoins. Chaque ligne de la nomenclature figée doit correspondre à un sous-OF du même arbre avec le même article fabriqué, la version figée et la quantité exacte. Le patch crée uniquement les besoins ouverts. La réception conforme accroche ensuite le lot au besoin de l’OF parent par le circuit standard.

Prévoir une période sans saisie atelier sur ces dossiers. La recherche utilise les index existants des arbres, réceptions et besoins. Le verrouillage prend les OF candidats et leurs enfants dans l’ordre des identifiants, avec quatre secondes au plus par attente et vingt-cinq secondes par instruction. Toute erreur annule la transaction. Sur PostgreSQL isolé, appliquer puis rejouer le SQL. Contrôler les quantités, le lot en piste Assemblage et les écritures de réception après rejeu. Exécuter le script `.verify.sql` sur chaque cible.

Les montages déjà engagés, les nomenclatures mixtes, les dossiers partiellement rattrapés, les quantités divergentes et les OF déjà réceptionnés ou couverts par un regroupement demandent une vérification métier. En cas de retour applicatif, conserver les besoins créés. L’API 3.0.8 sait les utiliser. Après réception ou prélèvement, leur suppression romprait le lien avec les lots et le journal. Pour une restauration des données, employer la sauvegarde de livraison dans une base neuve selon le runbook.

## Programme ponctuel

Appliquer `20261221_programme_ponctuel.sql` après les migrations des plans clients et avant l’API associée au [parcours de finalisation](production/finalisation-pt.md). Le patch ajoute une colonne texte facultative de 60 caractères à `pieces_techniques_operations` et à `of_operations`. Il ne recopie aucune valeur historique et ne modifie aucun droit.

Vérifier la sauvegarde restaurable et exécuter `support/20261221_programme_ponctuel.preflight.sql` sur la cible. Relever les tailles et propriétaires des deux tables. Contrôler tout champ préexistant avant de poursuivre. Prévoir une fenêtre calme pour deux verrous exclusifs, avec attente limitée à quatre secondes par verrou. Lancer ensuite `support/20261221_programme_ponctuel.verify.sql`. Sur copie isolée, tester la création d’un OF à partir d’une gamme avec les deux numéros, puis le cas sans programme ponctuel.

En cas de repli, revenir à l’API et au Web antérieurs en conservant les colonnes compatibles. Le script manuel `support/20261221_programme_ponctuel.rollback.sql` est réservé au cas où les deux colonnes viennent de cette migration et où aucune saisie n’a eu lieu. Il prend des verrous exclusifs et refuse de supprimer les colonnes renseignées.

## Retour de barre après débit

Le patch `20261219_material_bar_transfer_identity.sql` précède la mise à disposition du retour matière. Le déclencheur de protection de l’identité compare en texte les références documentaires des écritures de transfert avec l’identifiant UUID du mouvement. Il conserve les trois contrôles de rapprochement. Aucun changement de données, de droits, de colonne ou d’index.

Avant application, disposer d’une sauvegarde restaurable et exécuter `support/20261219_material_bar_transfer_identity.preflight.sql`. Vérifier l’empreinte de la fonction, le type de la référence, l’activation du déclencheur, la taille et le plan de lecture du registre sur copie représentative. Le rapprochement peut lire de nombreuses lignes sans index adapté. Programmer au calme. Le remplacement de la fonction est transactionnel, avec attente de verrou limitée à 3 s et durée par instruction à 15 s. En cas de dérive, interrompre et examiner la définition locale.

Après application, lancer `support/20261219_material_bar_transfer_identity.verify.sql`. Tester hors production le transfert, le rejet d’une mesure divergente et le rejeu sans doublon. En cas de repli, retirer d’abord le nouveau parcours et suspendre les transferts concernés. Le script `support/20261219_material_bar_transfer_identity.rollback.sql` restaure la définition précédente, y compris son incompatibilité texte/UUID éventuelle. Il ne contre-passe aucun mouvement comptabilisé. Préférer garder le correctif compatible avec les lecteurs précédents si seul le Web doit revenir en arrière.

Les routes GET et POST `/stock/material-bars/return` demandent lecture, création et validation de mouvement selon les habilitations Stock. Le GET prend le code. Le POST reprend code, barId, batchId et expectedVersion, ajoute measuredMm, destinationId et idempotencyKey. Seul un reliquat complet, disponible et mesuré à l’identique, peut changer d’emplacement dans le même périmètre. Conserver la clé lors d’une relance identique. Un conflit nécessite une relecture. Le mouvement porte le motif RETOUR_MATIERE.

## Départ de sous-traitance depuis une phase de gamme

Le patch `20261215_subcontract_wip_dispatch.sql` précède la nouvelle API. Il conserve les clés de lots existantes et autorise un départ sans lot uniquement avec une opération source réelle. Le retour physique conserve son lot en quarantaine. Le registre continue d’interdire toute modification et toute suppression des événements. Il n’y a ni création de stock, ni reprise des lignes historiques, ni extension de droits.

Exécuter le précontrôle `support/20261215_subcontract_wip_dispatch.preflight.sql` sur chaque cible. Vérifier les propriétaires, l’empreinte de la fonction 626, les trois déclencheurs, les colonnes attendues, les autorisations du rôle applicatif et la taille du registre. Vérifier la sauvegarde restaurable et la répétition sur copie. Le patch prend un verrou exclusif sur le registre et un verrou de référence sur les opérations. La vérification des contraintes et la création de l’index partiel lisent le registre. Choisir une plage sans saisies, avec cinq secondes au plus pour chaque attente de verrou et trente secondes par instruction.

Contrôler `support/20261215_subcontract_wip_dispatch.verify.sql`. Les gardes doivent rester actives, les deux contraintes validées, l’index prêt et les liens invalides à zéro. Avant toute saisie sans lot, le compteur de départs d’encours sans lot doit être nul. Livrer ensemble les lecteurs, l’API de départ et les écrans de réception compatibles. Le contrôle qualité, les justificatifs et les décisions de libération restent nécessaires.

Le retour de structure `support/20261215_subcontract_wip_dispatch.rollback.sql` s’effectue hors ligne, sous les mêmes limites de verrou. Il refuse toute perte de provenance et tout changement de la fonction depuis ce patch. Après un premier départ sans lot, conserver le schéma et des lecteurs compatibles et corriger en avant. Un ancien lecteur associé uniquement à la table des lots ignorerait les départs tracés par leur phase.

Le champ facultatif `issue_proposal` de `GET /subcontract-work-packages/:id` indique l’OF, la phase visée, les phases précédentes, les quantités conformes, déjà envoyées, restantes et disponibles. La quantité proposée tient compte des départs de tous les dossiers de la phase. Les retours ne recréditent pas le droit d’envoi. `source_kind` distingue `MATERIAL`, `TREATMENT` et `WIP`. En présence de plusieurs provenances, choisir une seule des origines proposées. Un blocage comporte un code et un message.

Avec `POST /subcontract-work-packages/:id/issues`, conserver la clé d’idempotence et envoyer une quantité entière positive, une unité et les éventuels justificatifs. `lot_id` est facultatif pour une seule origine disponible et interdit en mode `WIP`. Le serveur détermine alors lui-même `wip_predecessor_id`. La réponse reste identique. Le registre, le tableau et les options de réception distinguent le lot réel de l’identifiant d’opération. `POST /subcontract-work-packages/:id/returns` exige toujours le lot réel du retour. Les options de création peuvent présélectionner `operationId`, `evidenceDocumentId` et `evidenceLabel` lorsque le bon figé applicable correspond à la ligne.

## Gammes de finition et tarif Main-d’œuvre

`20261211_gamme_finitions_main_oeuvre.sql` ajoute trois types à la contrainte des opérations et enregistre les tarifs Main-d’œuvre à 40 €/h. Les tarifs déjà en vigueur le jour du changement et les tarifs programmés conservent leurs montants et dates. Le verrou de table pendant le remplacement puis la validation de la contrainte est limité par les délais de cinq secondes pour l’attente et de trente secondes par instruction. Vérifier la contrainte et les tarifs avec le script de support après sauvegarde.

En cas de retour applicatif, mesurer d’abord l’usage des nouveaux types dans les gammes. Un lecteur antérieur peut refuser une gamme qui en contient. Conserver les opérations et les tarifs existants. Si un nouveau code est déjà utilisé, rétablir un lecteur compatible par un correctif applicatif.

## Gestion matière

`20261210_gestion_matiere_centre_frais.sql` exige le centre Découpe du patch `20261119_gamme_atelier.sql`. Le nouveau centre Main-d’œuvre de la famille DECOUPE et le centre Découpe reçoivent chacun un tarif de 40 €/h. Si un tarif différent a déjà pris effet le jour même, le nouveau tarif démarre le lendemain. Les tarifs programmés après cette date restent en place. Les phases de gamme sans centre reçoivent CF-DECOUPE. Les affectations explicites, les montants historiques et les instantanés d’OF restent en place.

Le patch parcourt les opérations et verrouille uniquement les lignes à compléter, avec une attente de cinq secondes et une durée maximale de trente secondes. Vérifier les volumes et exécuter `support/20261210_gestion_matiere_centre_frais.verify.sql`. En retour applicatif, conserver ces affectations et tarifs compatibles avec l’ancienne API. Restaurer les valeurs nulles uniquement à partir des identifiants relevés avant application.

## Photos privées de la messagerie

Appliquer `20261209_chat_photos.sql` dans chaque base de société après le socle de messagerie et avant la nouvelle API. L’ancienne API reste compatible. Le script crée une table vide dont la clé primaire indexe le message. La clé étrangère prend un bref verrou sur `chat_messages` avec une attente limitée à cinq secondes, sans reprise de l’historique. Vérifier la clé primaire, la clé étrangère avec suppression en cascade et les deux contraintes validées avec `support/20261209_chat_photos.verify.sql`.

Le rôle applicatif doit pouvoir lire et insérer les photos. Les lectures vérifient la participation au même titre que les messages. Prévoir jusqu’à 5 Mio par photo dans la base, ses journaux et ses sauvegardes. Pour revenir à l’ancienne API, conserver la table et ses données.

## Prix de vente de référence à zéro

`20261209_allow_zero_article_sale_price.sql` autorise le zéro dans la fiche article, son historique et l’instantané de commande. Un prix inconnu reste à `NULL`. Appliquer après `20260827_article_sale_price_financial_analysis_672.sql` et avant l’API modifiée.

Les anciennes contraintes validées impliquent les nouvelles. Le remplacement prend de brefs verrous exclusifs sur les trois tables, sans rescanner leurs lignes. Les nouvelles contraintes contrôlent immédiatement les écritures. En cas de retour à l’API précédente, conserver la migration et l’historique des prix à zéro. Le retour aux contraintes strictement positives exige de vérifier l’absence de zéro dans les trois tables.

## Libération standard du BL après réception conforme

Appliquer `20261209_bl_reception_standard.sql`, puis
`20261209_bl_reception_standard_validation.sql` avant la nouvelle API. Les deux
identifiants de politique restent renseignés pour les dossiers et packs émis
sous politique signée. Une libération standard conserve la décision du lot et
le snapshot figé, avec les deux champs de politique à `NULL`.

Le premier patch prend brièvement des verrous exclusifs sur les deux tables
documentaires, avec une attente maximale de cinq secondes, sans réécriture de
l’historique. Le second contrôle les contraintes en parcourant les deux tables
avec un verrou compatible avec les écritures courantes. Mesurer les volumes
avant application et exécuter `support/20261209_bl_reception_standard.verify.sql`
après les deux patches. En retour applicatif, conserver le schéma et les preuves
créées. Une version antérieure bloque le parcours sans politique signée. Pour
consulter les nouveaux dossiers standard, conserver un Web compatible avec les
champs de politique facultatifs.

## Traitements des anciens OF · 20261207_subcontract_source_operation.sql

Appliquer après les deux correctifs de réception du 1er décembre et avant l’API. Le contrôle de clôture utilise le type de la phase source uniquement si la gamme figée omet le type. La migration vérifie l’empreinte de la fonction en place, puis remplace son corps en transaction. Aucun recalcul de l’historique. La recherche utilise la clé primaire de la phase source. Le délai d’attente de verrou est limité à cinq secondes.

Exécuter le script `support/20261207_subcontract_source_operation.verify.sql` et vérifier le résultat vrai. Pour revenir à l’ancienne règle, rétablir l’API précédente puis exécuter le script `.rollback.sql` du même nom. Les clôtures déjà justifiées restent acquises.

CERP stores SQL patch files in `db/patches/`. The local-first production
database is PostgreSQL on HYPERBOX2, database `cerp_prod`.

## Pointages simultanés de plusieurs OF

Appliquer `20261207_workshop_parallel_of.sql` avant de proposer le démarrage parallèle. Ce patch requiert les catégories de #274, le cas AUTO_MACHINE de #1038 et les classes GiST de btree_gist. Aucun pointage historique ne change. Les deux index uniques partiels portent désormais sur la ressource et l’OF. Trois exclusions GiST protègent les périodes par opérateur et par machine, et interdisent le partage d’une machine entre plusieurs opérateurs. Si #274 a laissé une exclusion absente pour cause d’historique incompatible, la nouvelle exclusion correspondante porte uniquement sur les segments ouverts.

Avant intervention, relever le volume et les définitions avec `db/patches/support/20261207_workshop_parallel_of.verify.sql`. Sauvegarder et répéter sur un volume comparable. Prévoir une fenêtre sans pointages pour le verrou exclusif et la reconstruction des index. Le délai d’attente de verrou est de 5 secondes et le délai par instruction de 90 secondes. Une erreur annule la transaction. Relire le même script de vérification après application et contrôler les trois exclusions et deux index valides.

Le lecteur précédent reste compatible avec les lignes existantes. Une restauration des anciennes contraintes après des pointages parallèles peut être impossible, y compris après fermeture des segments. Le script manuel `db/patches/support/20261207_workshop_parallel_of.rollback.sql` refuse alors la transaction intégralement. Conserver l’historique et la nouvelle structure en attendant une décision de reprise.

## Documents d’avoirs

`20261207_avoir_documents.sql` ajoute la liaison entre avoirs et documents
si elle manque. Vérifier les clés de `avoir` et `documents_clients`, puis
les droits de lecture et d’insertion de `cerp_app`. Aucun historique n’est
reconstitué. Les clés étrangères verrouillent brièvement les tables parentes.
Sur une table de liaison existante, vérifier le volume avant la création des
index qui bloque les écritures pendant sa durée. La limite d’attente de verrou
est de cinq secondes. Contrôler le lien PDF après émission et conserver la
table et ses données en cas de retour applicatif.

`20261204_piece_typed_designations.sql` ajoute deux colonnes facultatives aux pièces techniques. L’ajout sans valeur par défaut conserve les lignes existantes sans réécriture. Appliquer avant l’API qui lit les désignations T1 et T2. En cas de retour applicatif, conserver les colonnes pour préserver les désignations saisies.

Les deux patchs `20261204_operation_physical_conversion*` ajoutent et valident les quantités d’entrée et de sortie des conversions de phase. Les colonnes restent nulles pour les gammes et OF existants. La validation des contraintes se fait séparément pour limiter le verrou exclusif de l’ajout. Après une déclaration sur un OF converti, garder un lecteur compatible pendant un retour applicatif et conserver les colonnes.

`20261204_symmetric_of_split.sql` crée trois tables vides. Elles relient l’OF de découpe et d’usinage commun aux OF gauche et droite et enregistrent une décision de séparation par paire. La décision référence le PDF d’autocontrôle rempli de l’OF commun. Chaque OF de finition reçoit au maximum une pièce par paire conforme. Les réceptions utilisent les articles, lots et commandes de chaque côté. Le patch prend les verrous de référence des tables parentes sans réécriture des lignes existantes. Vérifier les membres, les phases et les droits en base isolée. Conserver les tables et suspendre les mutations et réceptions des OF liés si l’API doit temporairement revenir à une version antérieure.

## Montage et reliquats de fin de production

Les deux patchs du 2 décembre 2026 conservent les lignes existantes. Montage
élargit le contrôle de type des gammes avec une validation de la contrainte.
Le registre des reliquats crée deux tables vides. Une décision lie l’OF
terminé, l’affaire et la ligne de livraison à l’OF de reprise. Chaque crédit
relie ensuite une libération effective au mouvement, au lot et à la
réservation de livraison. L’offset de libération identifie les crédits
successifs d’une même réception.

Vérifier sur une restauration les deux applications ciblées, l’absence
d’altération des données et les droits SELECT/INSERT du rôle applicatif.
Rejouer les décisions concurrentes et une libération partielle répétée. En
repli, conserver les données et le schéma. Un lecteur antérieur omet les
affectations encore ouvertes. Avant le repli de l’API, maintenir le lecteur
de réception compatible ou mettre en pause les réceptions, libérations et
clôtures des OF reliés jusqu’à reprise. Après création d’une gamme Montage,
les lecteurs concernés doivent également connaître ce type.

## Retour de la dernière phase de traitement

`20261201_subcontract_terminal_receipt.sql` conserve le contrôle de fin des
phases intermédiaires et ajoute une preuve de fin de gamme fondée sur une
réception OF et sa répartition physique. Le contrôle exige un mouvement posté
sur l’article fabriqué et la concordance des quantités avec les origines.
L’installation remplace deux fonctions de contrôle et ne modifie aucun lot,
aucun mouvement et aucune réception historique.

Installer avant la nouvelle API et vérifier les deux fonctions avec les scripts
du dossier `support`. Préserver le schéma lors d’un retour applicatif après
le premier retour terminal enregistré. Le rollback SQL est réservé à une
recette sur `cerp_test` sans retour terminal enregistré.


## Réservation des barres avant validation technique de l’OF

`20261130_cut_plan_reservation_sources.sql` rattache chaque sélection à la ligne matière et à la version technique préparée. Les réservations successives de la même source peuvent se compléter. La validation technique rattache ensuite les réservations et les affectations d’achat au besoin de l’OF. Le paramètre existant `PRODUCTION_MATERIAL_WORKFLOW` active la sélection de coupe. Le scénario de retour applicatif conserve les deux patchs et les données de traçabilité. Suspendre les sélections avant gel pendant l’utilisation d’une version antérieure qui ignore ces identités.


## Besoins matière et appels d’offres

`20261130_material_purchasing.sql` crée un registre additif des besoins et
six tables d’appels d’offres. Le patch référence les OF, articles, besoins
matière, commandes, fournisseurs, devises et utilisateurs existants sans
modifier leurs lignes. Il reprend le déclencheur d’immutabilité existant
pour les pièces reçues. Les clés étrangères prennent les verrous de
référence des tables parentes pendant la création du schéma.

Les besoins liés à une commande existante restent lisibles par les anciens
lecteurs. En cas de retour applicatif, conserver le schéma et son registre.
Suspendre les écritures concernées pendant le retour et reprendre avec la
nouvelle API pour traiter les besoins et les consultations encore ouverts.
Vérifier la sauvegarde restaurée, les clés, les droits du rôle applicatif
et le parcours de réception tardive avant toute application en service.

## Regroupement d’usinage entre deux OF

`20261130_production_machining_groups.sql` crée deux tables vides pour lier les
phases d’usinage compatibles de deux OF validés. Les deux OF, leurs matières,
leurs pointages, leur planning, leurs commandes et leurs traitements restent
administrés par leurs parcours existants. Chaque membre ne peut appartenir
qu’à un regroupement d’usinage actif. La déliaison conserve le journal et les
quantités de la décision initiale. Le patch prend brièvement les verrous de
référence nécessaires sur les clés OF et utilisateur, sans réécriture métier.

L’API expose le drapeau de disponibilité après application du patch. Le
repli applicatif conserve les tables et leur historique. Une ancienne API
continue de lire les OF indépendamment du lien. Avant de revenir à une
ancienne API qui ne connaît pas les liens actifs, déliez-les par l’API qui
les a créés ou suspendez les mutations de quantité et consolidation sur
les OF concernés pendant le repli. Le patch demande
une restauration vérifiée sur une copie et une approbation séparée avant
une application dans toute base servie.

## Numérotation des lots et des barres reçues

`20261127_stock_lot_numbering.sql` ajoute deux séries indépendantes par base.
La première matière reçoit `MP-8000` et le premier traitement reçoit `TR-0001`
si ces séries sont libres. Le premier numéro tient compte des références de ces
séries déjà présentes. Chaque allocation est enregistrée avec la création du
lot. Les références et les stocks historiques sont conservés. Les corrections
de réservation protègent les séries MP et TR afin de préserver les préfixes
des barres et d'éviter de prendre un futur numéro du compteur.

Les barres reçues avec une longueur dans un lot MP reçoivent un suffixe
séquentiel par lot, partagé entre ses emplacements. Le code est conservé
au déplacement ou à la découpe de la barre. Les identifiants QR gardent
leur format opaque. Les barres existantes gardent leur code.

Après restauration vérifiée de la sauvegarde et drain des écrivains, appliquer
le seul patch avant la nouvelle API. Le patch prend un verrou exclusif sur
`stock_material_bars` pour ajouter et protéger la colonne, et installe une garde
de renumérotation sur `lots`. Comparer les lots,
barres, positions, mouvements et étiquettes avant et après. Au retour
applicatif, garder le schéma et les codes émis. L'ancienne API lit les lots MP
et TR déjà créés et peut continuer à utiliser l'identifiant historique BAR
dans ses vues de barres. Les réceptions réalisées pendant le repli utilisent
l'ancienne numérotation.

## Regroupement sur un OF planifié

`20261127_consolidation_existing_surplus.sql` ajoute la part du producteur déjà
engagée pour sa propre livraison et valide la contrainte élargie avant de retirer
la précédente. Les regroupements historiques conservent leurs règles. Le patch
prend un verrou exclusif sur `production_consolidations` et conserve toutes les
relations et quantités existantes. Le nouveau parcours nécessite une API qui lit
les regroupements sur surplus et réserve la part d’origine lors de la réception.
Après la première création `EXISTING_SURPLUS_V1`, le retour Web peut conserver
cette API. Un retour applicatif garde le schéma et les écritures courantes.

## Estimation d’achat des procédés spéciaux

`20261126_special_process_purchase_pricing.sql` ajoute le forfait et le minimum
de facturation au besoin d’achat de la pièce technique. Les deux champs sont
facultatifs, réservés aux traitements et distincts du tarif du fournisseur.
Le forfait exclut un prix unitaire. Un minimum accompagne un prix unitaire.
Le patch conserve tous les montants historiques et valide la contrainte sans
réécriture des lignes. Appliquer avant la nouvelle API après restauration
vérifiée des sauvegardes et suspension des écrivains du périmètre.

Le nouveau lecteur applique le forfait ou le seuil une seule fois au lot
chiffré. Le bon fournisseur conserve son catalogue choisi et son prix figé.
Après création de lignes avec de nouveaux tarifs, garder le lecteur .221 pour
le chiffrage lors d’un retour. Laisser le schéma additif et le registre en place.

## Contrôle opérateur des matières à réception

`20261126_receipt_operator_control.sql` ajoute un marqueur à `quality_control`.
Il reste faux pour les contrôles existants. La nouvelle contrainte est validée
avant de remplacer la précédente. La branche opérateur exige un contrôle de lot
de réception déjà décidé et le déclencheur vérifie le lien exact avec la ligne de
matière reçue, le fournisseur, l’article, l’unité et la population. Le contrôle
formel conserve ses règles de plan. Le patch ne transforme aucune ligne métier.

La validation de la contrainte conserve un verrou exclusif sur `quality_control`
pendant le patch. Après restauration vérifiée des sauvegardes, appliquer ce seul
patch avant la nouvelle API, avec le trafic d’écriture drainé. Comparer le compte
et l’empreinte des contrôles existants dans les scripts de préflight et de
vérification du lot. Un retour applicatif conserve le schéma et le registre
courants afin de préserver les relevés, les décisions et les entrées de stock.

## Pointage des prestations fournisseur hors stock

`20261126_free_supplier_service_receipts.sql` permet l'absence d'article
sur une ligne de réception issue d'un BCF de prestation libre. Le déclencheur
vérifie le fournisseur et le rattachement au bon. Les prestations concernées
n'admettent ni lot, ni destination, ni entrée en stock. Les lignes existantes
conservent leur article et le patch n'effectue aucun changement de données.

Le patch prend brièvement un verrou exclusif sur les lignes de réception.
Après le préflight et la restauration vérifiée des sauvegardes, le script
`db-patches.js up --only 20261126_free_supplier_service_receipts.sql` doit
précéder l'activation de l'API et du Web compatibles. Vérifier le registre,
la conservation des lignes existantes et la présence du déclencheur sur
chaque base concernée.

Le retour à la paire 2.1.13 est possible tant qu'il n'existe aucune ligne de
réception sans article. Après la première écriture, conserver un Web qui
accepte le champ `article_id` nul dans la fiche BCF et une API qui lit la
réception par jointure externe. La paire 2.1.13 sans cette compatibilité
ne sait pas afficher le détail de ces dossiers. Sur l’API compatible, le GET
du BCF et celui de la réception retournent le détail des prestations libres avec
`include_service_receipts=1`. Sans ce paramètre, le résumé filtre ces
lignes uniquement. Les réceptions, les totaux du bon et les pièces jointes
restent accessibles aux clients précédents. La fiche de réception complète est
disponible aux lecteurs qui demandent ce détail. Conserver le schéma, les preuves du BL et les quantités pointées
en cas de retour applicatif.

## Sub-piece references and assembly planning

`20261123_sub_piece_reference.sql` depends on
`20261123_crp_technical_pieces.sql`. It replaces the CRP reference check with
one that also accepts inherited `REP 01` through `REP 99` suffixes. It does
not update historical pieces or add another table. Apply only this patch
through the existing migration order after its isolated rehearsal and the
applicable delivery authorization.

Replacing and validating the constraint locks `pieces_techniques`; check
the deployment window and the application role's existing `erp_settings`
read/write rights during preflight. Assembly team and weekly presence use
settings keys, not a separate migration. An application rollback may retain
the wider constraint. Restoring the previous constraint requires a decision
about any suffixed references created after activation; do not silently
remove those references.

## Gammes atelier

`20261119_gamme_atelier.sql` adds nullable operation metadata and the improvement
receipt table. Existing operation, machine and cost-centre identifiers are
preserved. The seed reserves canonical centre codes and leaves an existing
centre and its rates untouched. New centres have no rate until Méthodes records
one. The Programmation centre is reserved for programming and stays out of the
operation selector.

Routing saves apply the new current routing to future orders. For existing
orders the explicit choice is executed in the same transaction against drafts
on the same technical version. Existing frozen definitions remain readable.
Apply the schema before activating the backend and frontend candidate. A runtime
rollback may keep the additive schema and receipts. Restoring the prior data
state after business writes requires the verified pre-upgrade backup.

Do not make schema changes directly on the VPS. The VPS must not become a
second writable database.

## Pièces techniques CRP

`20261123_crp_technical_pieces.sql` adds two nullable columns to technical pieces
and a counter per Paris business year. Existing pieces retain their data and
codes. A CRP creation and its first version use the same transaction as the
number allocation. Commercial scope and plan are exposed by the piece API, and
the fabricated article inherits the reference of the linked CRP piece.

Apply the patch before activating the corresponding backend. Adding the
constraint and index takes a lock on the technical pieces table. Run
`db/patches/support/20261123_crp_technical_pieces.verify.sql` after application.
An application rollback can retain the additive schema, but the old runtime
does not expose the CRP feature. Restoring the prior data state after a CRP
creation requires a verified backup.

## Gate de release SOL-06

Toute mise à niveau suit désormais `docs/runbooks/database-upgrade-sol06.md`.
Les commandes `db:migrations:inventory`, `db:migrations:preflight`,
`db:migrations:integrity` et `db:migrations:rehearse` couvrent respectivement
l'inventaire statique, la sauvegarde/prérequis en lecture seule, les comptages
et orphelins post-migration, puis la preuve complète dans PostgreSQL jetable.
Le patch `20260810_system_reference_data_readiness.sql` bloque côté base les
flux stock, planning et production dont les référentiels sont incomplets.

## SOL-20 — Outillage, dossier technique et GED

`20260813_sol20_tooling_technical_ged.sql` ajoute le cycle réservation/sortie/
retour/casse/usure, les paramètres datés, les exigences d'outils par indice et la
validation des liens GED canoniques. Utiliser le preflight, le verify et le rollback
du même nom dans `db/patches/support/`, puis suivre
`docs/runbooks/tooling-technical-ged-sol20-migration.md`. Le rollback refuse toute
suppression après création d'une preuve métier ; la restauration du dump devient
alors la seule stratégie de retrait de schéma.

## PDF autoritatifs — contrat de liens GED

`20260823_authoritative_pdf_ged_entity_contract.sql` enregistre les cinq parents
PDF absents du registre GED fermé de `cerp_test`. Il est immuable et reste
encadré par son preflight, son verify et son rollback fail-closed.

La production conserve volontairement le profil GED historique SOL-20, sans ce
registre externe. Les patches ordonnés
`20260823_authoritative_pdf_ged_compatibility_bridge.sql` puis
`20260823_authoritative_pdf_ged_legacy_profile_cleanup.sql` permettent d'exécuter
le contrat avec le runner normal sans changer durablement ce profil : le pont
refuse tout lien GED existant, installe un registre strict temporaire, puis le
cleanup vérifie les 17 types exacts avant de retirer uniquement les artefacts du
pont. Appliquer les trois patches dans une même fenêtre de maintenance, service
arrêté, après backup et preflight ; ne jamais baseliner le contrat sur le profil
legacy.

## Commands

Show patch status:

```bash
npm run db:patches:status
```

Preview pending patches without changing the database:

```bash
npm run db:patches:up -- --dry-run
```

Apply pending patches to the local database:

```bash
npm run db:patches:up
```

Record the current patch set as already applied without executing SQL:

```bash
npm run db:patches:baseline -- --dry-run
npm run db:patches:baseline
```

Use `baseline` only after confirming the restored database already contains the
schema represented by the current patch files.

The runner owns `public.cerp_schema_migrations`; patch files must not insert a
second, competing registry row. For `up`, it normalizes SQL line endings to LF
for a platform-independent SHA-256, removes a supported outer `BEGIN`/`COMMIT`
wrapper for execution, pins `standard_conforming_strings=on` transaction-locally
so its lexer matches PostgreSQL, and commits the patch plus `filename`, `sha256`
and `applied_at` together. A registry-write failure therefore rolls the patch back.
`baseline` remains a separate metadata-only operation: it never executes patch
SQL and is allowed only after the represented schema has been verified manually.

For targeted rollouts, registered `--only` patch basenames are immutable
selectors. The runner accepts the exact basename only, verifies its
canonical LF SHA-256, still evaluates the complete patch inventory for checksum
mismatches, and applies zero or one selected patch according to its
`pending`/`applied` status. The selector always reads the repository's canonical
`db/patches` directory; it refuses `--patch-dir`, substituted directories and
symbolic-link SQL files so a reduced inventory cannot conceal another applied
checksum mismatch. `--only` is deliberately unavailable to `baseline`.

The rate-limit table is owned by `cerp_app`. Its explicit table ACL is exactly
`SELECT`/`INSERT`/`UPDATE`/`DELETE` for that role, with no grant option, no
`PUBLIC` entry, no other grantee and no column ACL. The patch removes creator
default-ACL leakage before recording the migration. Effective ordinary table
rights are the same four DML privileges: `TRUNCATE`, `REFERENCES` and `TRIGGER`
are revoked. PostgreSQL ownership still carries inherent alter/drop/regrant
authority; verification and rollback account for that separately and reject
every owner other than `cerp_app`.

## Rules

- Before any database change, download or retrieve the latest SQL backup from
  the VPS/Coolify backup system first.
- Keep a local PostgreSQL backup as an additional safety net, but do not treat
  it as a replacement for the VPS/Coolify backup requested for CERP DB work.
- Prefer additive SQL changes.
- Do not edit a patch file after it has been applied; add a new patch instead.
- Review `checksum-mismatch` results before continuing.
- Apply primary patch files through `db:patches:up`, not directly with `psql`,
  so schema state and the migration registry cannot diverge.
- Keep passwords and `DATABASE_URL` out of Git, logs, and tickets.

## Issue #446 - Stock functional scopes OLD/NEW

Correctif applicatif du 2026-08-10 :

- l’alimentation PF de Base OLD utilise désormais le statut technique canonique
  `DRAFT`, accepté par la contrainte de `pieces_techniques`, au lieu de la valeur
  historique invalide `EN_DEVIS` qui provoquait le `500 INTERNAL_ERROR` ;
- une reprise OLD reste un mouvement d’ouverture autonome, sans clé étrangère
  vers une Affaire, une commande ou un OF ; les numéros éventuellement saisis
  sont seulement des repères texte sur le lot ;
- `20260810_stock_old_new_navigation_446.sql` ajoute de façon idempotente les
  clés `stock-base-old` et `stock-base-new` au catalogue persistant du module
  Stock, sans remplacer les clés déjà présentes. Son preflight et sa vérification
  sont en lecture seule ; son rollback est limité à `cerp_test`.

Ce nouveau patch de navigation peut être appliqué seul avec
`--only 20260810_stock_old_new_navigation_446.sql`. Son exécution sur
`cerp_test` puis `cerp_prod` reste soumise aux sauvegardes, contrôles et décisions
humaines décrits plus haut.

Application `cerp_test` réalisée le 2026-08-10 à 16:16 CEST : préflight et
vérification réussis, empreinte enregistrée
`4900f01411ab89349874fcd6d28993aa34a1ec560320d4d32b05489800bf3b9b`.
Sauvegarde de retour arrière conservée sous
`/var/backups/cerp/cerp_test_pre_446_nav_20260810-161340.dump` (SHA-256
`aabbb8c377db2f1b9fcaf5213fd9168fe54599b337329287da60d99a9c2a83e7`).
Application `cerp_prod` réalisée le 2026-08-10 à 17:03 CEST après confirmation
explicite de la cible : préflight et vérification réussis, même empreinte de
migration, six clés de navigation Stock distinctes. Sauvegarde production
conservée sous `/var/backups/cerp/cerp_prod_20260810-170142.dump` (SHA-256
`3ab2e6887e47a47e096c08862dddc255fd53ec65f73b54dc531a3abb92326a36`).

`20260731_stock_old_new_446.sql` is additive and was applied to both
`cerp_test` and `cerp_prod` on 2026-07-31. It adds the four fixed functional stores
`OLD-PF`, `OLD-MP`, `NEW-PF`, `NEW-MP`, lot opening provenance/traceability,
and the `Fourniture Client` label without changing the stable technical code
`achat_transforme`.

Required operating order: retrieve and verify a restorable backup, run the
read-only `db/patches/support/20260731_stock_old_new_446.preflight.sql`, apply
the patch to `cerp_test` using the normal runner, run the read-only
`...446.verify.sql`, then execute the business recipe (full stock: reservation
and BL without OF; shortage: delivery decision, then OF for the missing quantity).
The `...446.rollback.sql` script is test-only and refuses to delete the patch
as soon as OLD/NEW movements, lots, trace references, locations or Fourniture
Client values exist.

Deployment record (HYPERBOX2): the migration checksum recorded in both patch
ledgers is
`624bb347dfd0458b913cad1fe25affc71ef0bdf3a2a1e2c9250f6f10589af794`.
The verified pre-migration backups are
`/var/backups/cerp/cerp_test_pre_446_20260731-234440.dump` (74,339,659 bytes)
and `/var/backups/cerp/cerp_prod_20260731-234848.dump` (50,866,662 bytes).
Preflight, apply and read-only verification passed on both databases;
`cerp_test` was then reapplied successfully to confirm idempotence.

### Comportement applicatif après patch

Cette section ne décrit pas une nouvelle migration. Après le contrôle `OLD` puis
`NEW`, une commande entièrement couverte réserve le stock et prépare le BL sans
OF ni Planning. En cas de manque, le stock disponible est réservé et seuls les
manquants génèrent des OF ; la quantité proposée peut être majorée pour une
reconstitution volontaire de stock. Lors de la préparation du BL, une réservation
active provenant du lancement est transférée à la ligne de BL au lieu d'être
dupliquée. L'expédition crée la sortie de stock et synchronise la commande vers
`LIVRE`; l'état `FACTURE` ne peut suivre que l'émission Finance explicite.

Les paramètres légaux et la politique d'émission Finance restent à valider par
Finance/Juridique. Les recettes frontend et le déploiement applicatif restent à
compléter séparément.

## Issue #164 - Règles Articles / matière / Stock restantes

`20260729_articles_164_remaining_rules.sql` ajoute les sept profils matière
canoniques, le propriétaire du brut client, les longueurs industrielles
distinctes, la quantité linéaire par Article/lot et la base de prix fournisseur
`NONE`/`KG`/`M`.

La densité publique devient le kg/m³ dans une nouvelle colonne
`stock_nuances.densite_kg_m3`. La colonne historique `densite` reste en kg/dm³
et est synchronisée pour assurer la compatibilité ; la reprise applique
exactement `kg/m³ = kg/dm³ × 1 000`. L'audit du 2026-07-29 n'a trouvé aucune
densité renseignée dans `cerp_test` ou `cerp_prod`.

Ordre obligatoire : préflight, sauvegarde, patch sur `cerp_test`, verify,
rollback test-only, réapplication et recette. Le rollback refuse toute base
autre que `cerp_test` et toute nouvelle donnée utilisant les champs. Aucune
application automatique à `cerp_prod` n'est autorisée.

Validation du 2026-07-29 : sauvegarde `cerp_test` vérifiée, préflight vert,
application/verify/rollback/réapplication/verify réussis, patch enregistré sous
le SHA-256 `ecf89b47af9d62fe96642c232aad75a64f6414071fad7d3e5b4416d8658e1236`.
Les volumes sont restés 272 Articles matière, 0 lot, 233 lignes de mouvement et
0 prix fournisseur. `cerp_prod` n'a pas reçu ce patch.

## Issue #167 - Assistant d’import CLIPPER

Patch `20260726_import_assistant_167.sql` ajoute le staging reprenable, le
crosswalk CLIPPER vers CERP, l’idempotence de confirmation et l’idempotence de
création fournisseur/pièce. Il n’importe aucune donnée métier.

Les routes de l’assistant sont en plus verrouillées sur l’identité réelle du
pool PostgreSQL : `SELECT current_database()` doit retourner exactement
`cerp_test`, sinon l’API répond `409 IMPORT_TEST_DATABASE_REQUIRED`. Le routage
HTTP ne constitue donc pas à lui seul une autorisation d’import.

Ordre obligatoire sur `cerp_test` :

1. exécuter `support/20260726_import_assistant_167.preflight.sql` ;
2. appliquer le patch par le mécanisme normal ;
3. exécuter `support/20260726_import_assistant_167.verify.sql` ;
4. réaliser la recette pilote documentée dans `docs/import-assistant.md`.

Les contenus source et normalisés de staging sont purgés après 90 jours par
`fn_purge_expired_import_staging()`. Le crosswalk et la preuve minimale restent
conservés. Le rollback automatique est volontairement bloqué dès qu’une preuve
ou correspondance pourrait être perdue.

Validation du 2026-07-27 :

- défauts de données #168 et de validation de contraintes #169 corrigés et
  vérifiés avant la reprise ;
- `cerp_test` recréée depuis le dump vérifié
  `/var/backups/cerp/cerp_prod_20260727-020006.dump` ;
- ancienne base préservée sous
  `cerp_test_pre_import_167_168_169_20260727_0200`, connexions désactivées ;
- volumes et empreintes des 303 tables identiques avant patch ;
- patch #167 appliqué avec les objets possédés par `cerp_app` ;
- preflight, verify, accès runtime et smoke transactionnel réussis ;
- zéro résidu du smoke test, zéro lien de catégorie orphelin et toutes les clés
  étrangères publiques validées ;
- assistant d’import présent uniquement dans `cerp_test`, aucune table de
  staging #167 créée dans `cerp_prod`.

## Issue #168 - Réparation des catégories Article orphelines

Patch `20260727_repair_article_category_orphans_168.sql` répare deux liens
résiduels laissés par un Article de recette supprimé. La reconstruction de
l’Article est interdite car sa Pièce technique et son Affaire n’existent plus.

La réparation est bornée par l’identité et les SHA-256 des preuves, rescane
toutes les références Article, copie les lignes originales dans
`erp_audit_logs`, retire uniquement les deux liens puis valide la clé étrangère.
Le preflight est en lecture seule. Le rollback est limité à `cerp_test` et
restaure exclusivement les lignes conservées dans l’audit.

Voir `docs/data-integrity-repair-168.md`.

Validation du 2026-07-27 : cycle complet avec rollback sur `cerp_test`,
sauvegarde production vérifiée, correction appliquée et enregistrée sur
`cerp_prod`, puis comparaison canonique des 300 tables non concernées sans
aucune différence.

## Issue #55 - Recursive Fabrication Tree

Patch `20260624_recursive_fabrication_tree_of_hierarchy.sql` adds only new
structures for recursive OF generation:

- `of_generation_batches` tracks one recursive generation batch from a command
  line.
- `ordres_fabrication` gains parent/root/generation metadata for OF trees.
- `of_structure_snapshot` freezes the fabrication tree context at generation
  time.
- `of_operations.source_piece_operation_id` links copied OF operations back to
  the source routing operation.

This patch does not rename or remove historical tables. The technical table
`pieces_techniques_nomenclature` remains the manufactured parent/child
structure, while `pieces_techniques_achats` remains the purchase/procurement
structure.

## Issue #141 - Codification, versions techniques et VSM

Patch `20260713_codification_versions_of_vsm.sql` is additive and must be
applied to `cerp_test` before any production decision. It adds:

- the external-index/internal-revision separation and immutability triggers on
  `piece_technique_versions`;
- an applicable-version reference and SHA-256 technical snapshot for each OF;
- controlled VSM/document evidence metadata for Project Office.

Run `db/patches/support/20260713_codification_versions_of_vsm.verify.sql`
after application.

Before `cerp_test` and again before `cerp_prod`, run the read-only
`db/patches/support/20260713_codification_versions_of_vsm.preflight.sql`.
It reports missing/ambiguous client-plan-index mappings, old index collisions,
OFs already in use, migration state and sequence counters. It never updates
data and no automatic mapping is permitted for an ambiguous row.

Project Office evidence requires `CERP_DOCUMENTS_ROOT` in production. It must
be an explicit persistent, shared mount available to every application
instance; the API refuses evidence storage when production lacks that setting.
The companion rollback script is deliberately guarded and refuses to remove
post-migration technical versions/metadata, code allocations, quality-control
references, retained OF snapshots, or Project Office evidence. The additive
The VSM file category is enforced by the dedicated
`project_evidence_files_category_check` table constraint. The patch deliberately
does not alter the historical `po_evidence_type` enum, which can be owned by the
administrative PostgreSQL role while runtime patches are executed by `cerp_app`.

## Issue #165 - Parc machines

Patch `20260722_machine_park_165.sql` is additive and idempotent. It reserves the central `MCH` scope, makes unknown hourly rates nullable with explicit provenance, adds a legacy alias, enforces code immutability, records creation idempotency, links machine unavailability to canonical `planning_events`, and adds maintenance plans/events plus document metadata/removal fields.

Before any application, run `db/patches/support/20260722_machine_park_165.preflight.sql`. Apply only to `cerp_test` after an approved backup, then run `20260722_machine_park_165.verify.sql`. The guarded rollback refuses to drop structures once machine-park business rows exist and intentionally preserves rate provenance/code immutability where reverting would lose traceability. No #165 script is authorized to write `cerp_prod` without a later human production decision.

## Issue #223 - Réceptions de production

Patch `20260723_production_receipts_223.sql` adds an immutable, actor-scoped
idempotency ledger (`of_receipts`), explicit lot links on stock batches and
reservations, and the read model `v_stock_lot_availability`. Physical on-hand,
quarantine, blocked, reserved and available quantities remain distinct.

Run the matching `preflight` and `verify` scripts from `db/patches/support`.
The rollback is restricted to `cerp_test` and refuses to continue once a
receipt or lot-level reservation exists. Validation on 2026-07-23 used the
isolated `cerp_test` clone first. After explicit human approval, production was
backed up to `cerp_prod_pre_223_20260723_145750.backup` (SHA-256
`9a037c37563e1bbc57fa34b7e8c3fd2aaa1cca09e0b994628e5f0d4e9ab83dc1`),
then the patch was applied, verified and recorded in
`public.cerp_schema_migrations`.

## Issue #225 - Stock, lots, mouvements, magasins et inventaires

Patch `20260723_stock_traceability_225.sql` extends the existing stock ledger
with actor-scoped immutable command receipts, correlated reversals/transfers,
quality-aware availability, source-backed reservations, lot genealogy and
versioned inventory snapshots/count events. Posted and cancelled industrial
evidence cannot be rewritten.

Run `20260723_stock_traceability_225.preflight.sql` before applying the patch
and `20260723_stock_traceability_225.verify.sql` afterwards. The #225 support
scripts are restricted to `cerp_test`; the guarded rollback refuses to drop
structures once #225 evidence exists. Patch application itself remains under
the migration runner, backup policy and explicit human environment gate. The
preflight also checks the cross-module users, units, warehouses, locations,
orders, OF, BL, affairs, lot and batch prerequisites inherited from the active
schema.

No `DATABASE_URL` for `cerp_test` was configured in the #225 workspace on
2026-07-23, so the patch was not applied or registered on any database.
`cerp_prod` was not modified.

## Issue #274 - Suivi et pointage de production 360

Patch `20260726_production_execution_274.sql` consolidates
`production_pointages` and `of_time_logs` without deleting or rewriting either
history. `production_pointages` is canonical; correlated legacy rows carry
`pointage_id` and are excluded from the residual term of
`fn_production_operation_real_hours`, so a minute is counted exactly once.

The compatibility adapter is a PostgreSQL trigger on `of_time_logs`. It mirrors
legacy START/STOP into the canonical pointage inside the same transaction,
preserving the historical HTTP contract and preventing partial state.

Support files:

- `preflight.sql`: read-only prerequisites, volumes and overlap detection;
- `verify.sql`: structure, categories, constraints and independent
  anti-double-counting proof;
- `smoke.sql`: runs as `cerp_app`, exercises START/double START/STOP and rolls
  back all fixtures;
- `recompute-history.sql`: updates only derived `temps_total_real`, guarded by
  an explicit `expected_database`;
- `rollback.sql`: test-only and refuses to remove structures carrying evidence.

On 2026-07-26, `cerp_test` was backed up, migrated, verified, replayed and
smoke-tested successfully. Preflight found no overlaps and no historical gap;
the recompute changed zero operations. The production application remains a
separate backup/preflight/verify gate.

## Issue #228 - Qualite industrielle 360 : plans, controles, liberation, NC, derogations et CAPA

Patch `20260725_qualite_360_228.sql` adds the governance layer the Qualite
module was missing: versioned control plans with an immutable published state,
a canonical plan snapshot with its SHA-256 fingerprint frozen on each control
execution, a quantity ledger enforced by CHECK constraints (controlled <=
population, conforming <= controlled, released <= conforming, consumed <=
released, dispositions <= population), append-only release decisions, a
derogation/concession registry with immutable consumptions, a bounded 5 Why /
8D structure, and actor-scoped idempotency receipts.

The patch is **additive, idempotent, transactional and inactive**: it creates
no plan, no derogation, no release decision and no disposition, it never
touches `public.lots` statuses and it never writes a stock movement. Historical
enums are **extended, never duplicated** — `quality_nc_status` gains `DRAFT`,
`DISPOSITION`, `VERIFICATION` and `CANCELLED`; `quality_entity_type` gains
`PLAN`, `DEROGATION` and `RELEASE`; the disposition CHECK list gains `RECHECK`.
The new enum values are deliberately not consumed inside the same transaction,
per the documented PostgreSQL 12+ restriction on `ALTER TYPE ... ADD VALUE`.

Codification: `public.fn_next_issued_code_value` gains the `PC` (control plans)
and `DER` (derogations) scopes, exactly as `#172` added `BCF`. The function body
is otherwise identical; only the whitelist regex changes.

Guard triggers installed by the patch:

- `trg_protect_quality_plan_228` / `trg_protect_quality_plan_char_228` — a
  published or archived plan and its characteristics are immutable.
- `trg_protect_quality_snapshot_228` — the applied plan snapshot, its hash, the
  population, the unit and the source of a validated control cannot be rewritten.
- `trg_protect_quality_measurement_228` — a measurement of a validated control
  requires an audited revision and can never be deleted.
- `trg_quality_*_append_only_228` — event log, measurement revisions, release
  decisions, derogation consumptions and command receipts are append-only.
- `trg_protect_quality_derogation_228` / `trg_check_quality_derogation_cap_228`
  — an approved derogation keeps its scope, deviation and caps, consumption
  never decreases, and consumptions cannot exceed the approved maximum.
- `trg_protect_quality_documents_228` — quality documents are removed logically
  only, a decision-evidence document cannot be removed, and the file identity
  (hash, storage path) is immutable.

Run `db/patches/support/20260725_qualite_360_228.preflight.sql` before applying
and `...verify.sql` afterwards. All three support scripts are restricted to
`cerp_test`. The rollback refuses to continue once a release decision, a
derogation consumption, a measurement revision, a plan snapshot, an extended NC
status or any new column value exists; enum values added by #228 cannot be
removed by PostgreSQL and stay in place.

Le patch #228 a été appliqué et vérifié le 2026-07-25 sur `cerp_test`, puis sur
`cerp_prod` après sauvegarde. L'application par le rôle administratif a révélé
un écart d'ownership sur huit tables : le schéma était présent, mais les
connexions runtime `cerp_app` recevaient des erreurs de permission. Le correctif
#132 ci-dessous ferme cet écart sans modifier de donnée métier.

### Issue #132 - Runtime access for Qualite 360

Patch `20260725_qualite_360_228_runtime_access.sql` corrects the ownership of
the eight tables introduced by #228. When the #228 patch is executed by the
administrative PostgreSQL role, those tables otherwise remain owned by
`postgres` and API connections using `cerp_app` receive permission errors.

The corrective patch is transactional and idempotent. It changes no business
row and hands only the #228 tables to the existing runtime owner `cerp_app`.
Run the matching preflight and verification scripts on `cerp_test` first. The
rollback is also restricted to `cerp_test` and only restores the previous
`postgres` owner; it never drops schema or business data.

Validation du 2026-07-25 :

- tests de garde du patch : 23/23 ;
- préflight, application et vérification sur `cerp_test` ;
- sauvegarde `cerp_prod` exécutée avant changement ;
- application transactionnelle sur `cerp_prod` ;
- les huit tables sont possédées par `cerp_app` et
  `has_table_privilege(..., 'SELECT,INSERT,UPDATE')` retourne vrai ;
- le Centre Qualité de production recharge sans erreur API v2.

## Release industrielle 360 du 2026-07-26

Avant toute écriture, `cerp_prod` a été sauvegardée dans
`/var/backups/cerp/cerp_prod_release_20260726-1615.dump`. Le fichier mesure
37 706 913 octets et son catalogue `pg_restore --list` contient 3 146 entrées.

Les préflights ont été exécutés en lecture seule, puis les patches ont été
appliqués transactionnellement et vérifiés dans cet ordre :

1. `20260726_production_execution_274.sql` : schéma déjà présent et conforme ;
   enregistrement de l'état vérifié dans `cerp_schema_migrations` ;
2. `20260726_tracabilite_360_142.sql` : table de consommation matière,
   contraintes, trigger append-only, index, durcissement as-built et ownership
   `cerp_app`, sans backfill déduit ;
3. `20260726_fix_facturation_child_trigger_227.sql` : création d'une ligne de
   facture prouvée, immutabilité après émission prouvée avec SQLSTATE `55000`,
   transaction de test annulée et zéro résidu ;
4. `20260726_reporting_commercial_360_275.sql` : 17 index présents, valides et
   prêts, lisibilité applicative confirmée ;
5. `20260726_pieces_techniques_landing_146.sql` : 6 index présents, valides et
   prêts.

Les cinq lignes du registre portent les empreintes SHA-256 exactes des fichiers
versionnés. Aucun jeu de données de recette n'a été conservé dans `cerp_prod`.

## Issue #169 - Validation des références vers les articles fabriqués

Patch `20260727_validate_article_fabrique_references_169.sql` valide les trois
clés étrangères historiques de `commande_ligne`,
`commande_cadre_release_ligne` et `ordres_fabrication` vers
`articles_fabrique`. Elles avaient été créées avec `NOT VALID` par
`20260319_articles_domain_subtypes.sql`.

Le préflight prouve d'abord que chaque référence non nulle possède sa cible.
Le patch est transactionnel, idempotent, limité à `cerp_test` et `cerp_prod`,
et ne modifie aucune ligne métier. La procédure et le rollback test-only sont
documentés dans `docs/article-fabrique-fk-validation-169.md`.

Validation du 2026-07-27 : cycle complet avec rollback sur `cerp_test`,
sauvegarde production vérifiée, trois contraintes validées sur `cerp_prod`,
zéro référence invalide, toutes les clés étrangères publiques validées et
empreintes des 302 tables métier inchangées.

## Issue #315 - RBAC multi-rôles

Le patch `20260727_user_multi_roles_315.sql` crée un catalogue de rôles
applicatifs et les affectations plusieurs-à-plusieurs entre utilisateurs et
rôles. Il conserve `users.role` comme rôle principal de compatibilité et
reprend chaque compte existant dans `user_role_assignments`. Les attributions,
révocations et reprises sont conservées dans le journal append-only
`user_role_assignment_events`, avec l'acteur lorsqu'il est connu.

Le patch préalable `20260727_user_account_profile_optional_315.sql` permet de
créer le compte ERP avant de connaître les données RH sensibles. Téléphone,
adresse, date de naissance et NIR restent `NULL` plutôt que d'être remplacés
par des valeurs fictives. Les contraintes `UNIQUE` restent en place et
s'appliquent dès qu'une valeur réelle est renseignée.

Le patch est transactionnel et idempotent. Il accorde explicitement au rôle
applicatif de moindre privilège `cerp_app` la lecture du catalogue, la gestion
des affectations et uniquement la lecture/ajout du journal append-only. Son
script de vérification contrôle la présence des trois tables, le catalogue
actif, l'absence de compte sans affectation de son rôle principal et ces
privilèges applicatifs, y compris l'absence de droit `UPDATE`/`DELETE` sur le
journal. Le rollback de support supprime uniquement les trois nouvelles
tables ; il ne modifie aucune ligne de `users`.

Ordre obligatoire : exécuter
`support/20260727_user_multi_roles_315.preflight.sql`, appliquer les deux
patches sur `cerp_test`, exécuter leurs vérifications, puis réaliser la recette
des sessions mono-rôle et multi-rôles. Une validation humaine explicite reste
obligatoire avant toute application sur `cerp_prod`.

Validation d'exploitation du 2026-07-27 : sauvegarde `cerp_test` vérifiée,
application des deux patches et recette des sessions multi-rôles sur l'API
isolée ; sauvegarde `cerp_prod` vérifiée par catalogue et SHA-256 avant
application identique. Les deux bases exposent 33 rôles actifs, aucun compte
sans rôle principal et des privilèges applicatifs conformes. La recette a
couvert 17 comptes provisionnés, 64 affectations et six profils d'accès
représentatifs, sans modifier le compte administrateur existant.

## Issue #326 - Tour de contrôle des accès

Le patch `20260727_admin_access_tower_326.sql` installe le socle du filtrage
module par compte : la colonne marqueur `users.is_superadmin`, le catalogue
`app_modules`, les décisions explicites `app_module_user_access` et le journal
append-only `app_module_access_events`, protégé par le même mécanisme de trigger
que `user_role_assignment_events` (#315).

Le patch est transactionnel, idempotent et strictement additif. Il ne pose
aucune restriction : les vingt modules du catalogue naissent avec
`enabled_by_default = true`, et une restriction ne peut résulter que d'une
décision explicite tracée. La réapplication met à jour le libellé, la
description, la catégorie, les préfixes d'API, les clés de navigation et l'ordre
d'affichage, mais **jamais** `enabled_by_default` ni `is_active` : une décision
d'exploitation déjà prise ne doit pas être effacée par une migration. Seule
exception assumée, le drapeau `is_protected` du module `administration` est
réaffirmé, et les éventuelles restrictions posées sur un module protégé sont
supprimées — c'est ce qui garantit qu'aucune décision ne peut rendre l'ERP
inadministrable.

Le journal ne porte volontairement aucune clé étrangère : le trigger append-only
interdit tout `UPDATE`, donc un `ON DELETE SET NULL` sur `user_id` ferait échouer
la suppression d'un compte. Le journal doit survivre à la disparition de l'acteur
comme de la cible.

Le patch accorde à `cerp_app` le strict nécessaire : lecture du catalogue et
`UPDATE` limité aux seules colonnes `enabled_by_default` et `updated_at`, gestion
complète des décisions utilisateur, lecture et ajout seulement sur le journal.
Le script de vérification contrôle ces privilèges, y compris l'absence de droit
`INSERT`/`DELETE` sur le catalogue, l'absence de droit `UPDATE` sur `module_key`
et l'absence de droit `UPDATE`/`DELETE` sur le journal. Il vérifie aussi que les
vingt clés de module attendues sont présentes : une clé manquante ferait
silencieusement tomber le gate serveur en mode ouvert sur le module concerné.

Le statut superadmin n'est accordé par **aucune API**. `is_superadmin` est exposé
en lecture seule par `/admin/users` et `/admin/users/:id` ; le fournir dans le
corps d'un `PATCH` est un rejet de validation, pas une ignorance silencieuse. Le
seul chemin d'octroi est le seed gardé
`db/seeds/access-tower-superadmin-keenan.sql`, qui refuse de s'exécuter sur
`cerp_prod` sans `SET cerp.access_tower_superadmin_approved = 'KEENAN'`, refuse
si la colonne n'existe pas encore, et refuse si le nom d'utilisateur ne
correspond pas exactement à un compte unique.

Ordre obligatoire : exécuter
`support/20260727_admin_access_tower_326.preflight.sql`, appliquer le patch sur
`cerp_test`, exécuter la vérification, appliquer le seed superadmin sur
`cerp_test`, puis réaliser la recette navigateur de la tour de contrôle. Une
validation humaine explicite reste obligatoire avant toute application sur
`cerp_prod`. Le rollback de support supprime les trois tables, le trigger, sa
fonction et la colonne ajoutée ; il ne modifie aucune ligne de `users`.

Le socle serveur tolère l'absence de ce patch : une erreur PostgreSQL `42P01`
fait passer le gate en mode ouvert avec un avertissement journalisé, et
`/api/v1/auth/access-profile` répond `{ "is_superadmin": false, "modules": [] }`
en 200. Briquer l'ERP entier serait pire que ne pas filtrer. Dès que
l'infrastructure existe, la décision redevient fermée par défaut.

État au 2026-07-27 : patch, scripts de support et seed **écrits et versionnés,
appliqués sur aucune base**. Ni `cerp_test` ni `cerp_prod` n'ont été modifiés.

## Issue #402 - Granularité des modules récents dans la Tour d'accès

Le patch `20260730_repair_module_catalog_visibility_402.sql` fait apparaître
séparément dans la matrice d'habilitation : **Pièces techniques**,
**Bibliothèque de finitions**, **Méthodes — Centres de frais**, **Méthodes — Parc
machine** et **Gestion documentaire**. Les nouveaux espaces sont ainsi réglables
compte par compte, sans donner accès à toute la rubrique Données techniques.

Le patch est transactionnel et idempotent. Les nouveaux modules héritent une seule
fois de l'état actif et du défaut historique de `pieces-techniques`; il ne réécrit
jamais ensuite leurs paramètres d'exploitation. Les overrides existants sur les
nouvelles clés sont conservés, et un override historique de `pieces-techniques`
est recopié vers les trois sous-espaces seulement lorsqu'aucun réglage dédié ne le
remplace. Aucun droit métier, donnée industrielle ou compte utilisateur n'est créé.

Ordre de recette : préflight #402, sauvegarde et application sur `cerp_test`,
verify #402, contrôle navigateur de la Tour d'accès avec un compte non superadmin,
puis seulement le même enchaînement sur `cerp_prod` après validation humaine. Les
scripts de préflight et de vérification refusent toute autre base. Le backend qui
porte le nouveau catalogue doit être redémarré dans la même fenêtre que le patch :
le résolveur de routes est volontairement côté code et ne doit pas cohabiter avec
la version de catalogue précédente.

## Mentions légales obligatoires de l'entité émettrice

Le patch `20260729_finance_legal_mentions.sql` fait suite au rendu unique des pièces
financières (#216). Il crée la table versionnée `finance_legal_mentions` et la fonction de
résolution `fn_finance_issuer_snapshot(biller_id, date)`, puis amorce l'entité émettrice.
Le correctif additif `20260729_finance_legal_mentions_hardening_221.sql` interdit les
chevauchements de périodes, sérialise les écritures concurrentes par émetteur et rend la
résolution explicitement déterministe. Le patch initial avait déjà été appliqué sur
`cerp_test` avant la revue #221 ; conformément à la règle d'immutabilité des patches
exécutés, il n'a pas été modifié.

Constat relevé le 2026-07-29 sur `cerp_test` **et** `cerp_prod` :

- `public.factureur` ne porte **aucune** colonne légale — ni `siret`, ni `siren`, ni `rcs`,
  ni `vat_number`, ni `capital_social`. Le serveur filtrait pourtant `to_jsonb(factureur)`
  sur exactement cette liste (`ISSUER_LEGAL_FIELDS`) : le filtre ne retenait jamais rien et
  aucune mention obligatoire n'était imprimée ;
- `public.factureur` est **vide** sur les deux bases, comme `finance_billing_policies` et
  `facture`. Aucune facture n'a jamais été émise par ce chemin, donc **aucun exemplaire
  immuable à préserver**.

Le versionnement n'est pas décoratif : une facture émise porte les mentions **en vigueur à
sa date d'émission** et ne se régénère jamais. Des colonnes posées sur `factureur` seraient
réécrites en place et falsifieraient rétroactivement l'historique ; une nouvelle version
laisse les instantanés déjà figés résoudre la leur. Un index unique partiel garantit au plus
une version ouverte par émetteur, sans quoi la résolution à une date donnée ne serait pas
déterministe.

Valeurs amorcées pour CROIX ROUSSE PRECISION, et leur source :

- registre national des entreprises (INPI) via `annuaire-entreprises.data.gouv.fr`, SIREN
  380569012, consulté le 2026-07-29 : forme juridique SARL (catégorie INSEE 5499), capital
  21 000,00 € fixe, TVA `FR73 380 569 012`, siège 530 rue de la Dombes, Les Échets,
  01700 Miribel, immatriculation du 28/01/1991 ;
- facture papier CERP n° 5256 du 24/07/2026 : pénalités 12,50 % annuel, escompte 1,50 %
  mensuel, réserve de propriété, TVA acquittée sur les encaissements, coordonnées bancaires.

Deux numéros de TVA figurent sur cette facture papier. Les deux clés de contrôle sont
valides mais portent sur des SIREN différents : seul `FR73 380 569 012` est cohérent avec le
SIRET `380 569 012 00020`. `FR40 800 163 065` est celui du client, pas de l'émetteur.

Deux mentions ont été **ajoutées** parce qu'elles manquaient à la facture papier et sont
obligatoires : l'indemnité forfaitaire de recouvrement de 40 € (art. D441-5, décret
2012-1115) et la ville du RCS — Miribel relève de l'Ain, dont le ressort unique est le
greffe de Bourg-en-Bresse. « RCS : 380569012 » sans ville est incomplet au regard de
l'art. R123-237.

`effective_from` est fixé au 1er janvier 2026 : c'est la période la plus large que l'on
puisse couvrir sans affirmer ce qui était en vigueur les années précédentes. Aucune facture
n'existant en base, aucune pièce ne se retrouve hors période.

Ordre obligatoire : exécuter `support/20260729_finance_legal_mentions.preflight.sql`,
appliquer les deux patches dans l'ordre sur `cerp_test`, exécuter la vérification. Le
rollback est restreint à `cerp_test` et refuse de s'exécuter dès qu'une pièce porte un
instantané d'émetteur. Une validation humaine explicite reste obligatoire avant toute
application sur `cerp_prod`.

Validation du 2026-07-29 : sauvegarde `cerp_prod_20260729-110843.dump` (50 642 473 o)
vérifiée avant toute écriture ; préflight en lecture seule confirmant 0 factureur,
0 politique et 0 facture ; patch appliqué et enregistré dans `cerp_schema_migrations`
(SHA-256 `814dcc7dbb51dd13eb3ce2a3656ce729716b8d7e7f66ac473d31e79e0e461a4d`) ; vérification
complète réussie — 11 contraintes, une seule version en vigueur, instantané portant les
treize clés obligatoires, résolution hors période rendant l'identité **sans** mentions, et
`finance_legal_mentions` possédée par `cerp_app`. **`cerp_prod` n'a pas été modifiée.**

# 20260809 — Account invitation and administrative reset idempotency (SOL-02)

`20260809_account_invitation_activation.sql` adds one-use administrative invitations and idempotency metadata for administrative password-reset creation. Run the matching support preflight, take a restorable backup, apply, then run verify. The rollback is intentionally refused once account-lifecycle evidence exists; disable application routes and preserve evidence instead.

## 20260814 — Intelligence qualité, coûts, causes et SPC (SOL-22)

`20260814_sol22_quality_intelligence.sql` ajoute le catalogue de causes, le ledger
append-only des coûts qualité et les politiques SPC versionnées. Il renforce aussi
la vérification des CAPA exigeant une preuve. Exécuter le preflight, produire et
restaurer un dump vérifié, appliquer avec le runner de patches puis exécuter le
verify. Le rollback support est limité à `cerp_test` et refuse toute suppression
dès qu'une cause, un coût ou une politique SOL-22 est utilisé. La procédure complète
est dans `docs/runbooks/quality-intelligence-sol22-migration.md`.

# 2026-08-14 — API contract and signed outbound webhooks (SOL-28)

`20260814_api_contract_webhooks_sol28.sql` adds the encrypted subscription,
minimal event projection, delivery/retry/dead-letter, idempotency receipt and
append-only audit boundary described by ADR-0074. Run the matching preflight
after a verified encrypted backup, apply only the immutable registered patch,
then run the verify script and an idempotent replay. Rollback is allowed only
before any subscription, delivery, command receipt or audit evidence exists;
after use, disable the worker and preserve evidence.

# 2026-08-14 — Identification industrielle versionnée (SOL-30)

`20260814_identification_labels_sol30.sql` ajoute le registre d’étiquettes, les événements d’impression et de scan, les reçus idempotents et l’audit append-only. Le contenu imprimé est limité à `CERP:1:<public UUID>` et seul son SHA-256 est enregistré lors d’un scan. Exécuter le preflight après une sauvegarde chiffrée vérifiée, appliquer uniquement le patch immuable, exécuter le verify puis un rejeu. Le rollback SQL refuse de supprimer des preuves ; après première utilisation, désactiver les routes et conserver les tables.

# 2026-08-14 — Portail client isolé (SOL-29)

`20260814_client_portal_sol29.sql` ajoute les identités portail séparées des utilisateurs ERP, les jetons à usage unique, reçus idempotents, publications GED explicites, accusés et audits append-only, limites d’authentification persistées et trois projections commerciales en liste blanche. Le trigger `trg_client_portal_ack_tenant_guard_sol29` refuse aussi un accusé entre deux clients différents. Exécuter le preflight après une sauvegarde vérifiée, appliquer seulement le patch immuable, lancer le verify puis un replay. Le rollback est autorisé uniquement avant toute preuve portail ; après usage, désactiver les routes et conserver les données d’audit.

# 2026-09-01 — Écarts d’inventaire visibles dès la pause

`20260901_stock_inventory_draft_adjustments.sql` relie chaque mouvement
d’ajustement d’inventaire à sa ligne de snapshot. Un écart sauvegardé crée un
mouvement `DRAFT`, sans impact sur le stock ; la clôture approuvée comptabilise
ce même mouvement. Une correction ramenée au théorique ou l’annulation de la
session passe la preuve en `CANCELLED` sans suppression. Exécuter le preflight,
réaliser et vérifier une sauvegarde restaurable, appliquer le patch puis lancer
le verify sur `cerp_test` avant de répéter la même séquence sur `cerp_prod`. Le
rollback en place est volontairement refusé dès lors qu’il pourrait supprimer
un lien d’audit.

## Rattachement des prestations de sous-traitance aux phases

Le patch `20261204_subcontract_operation_links.sql` autorise les lignes
`SOUS_TRAITANCE` sur les opérations externes du même dossier. L’article doit
appartenir à la pièce technique. Le lien conserve les identifiants de phase
et de prestation. Le changement de numéro de phase se répercute sur la ligne
d’achat liée. Les règles de rattachement des matières et des procédés spéciaux
restent applicables.

Le patch remplace deux fonctions. Il réutilise les déclencheurs et index
existants, sans réécriture des lignes. Le preflight conserve les définitions
antérieures. Un retour à la version précédente de l’API conserve les fonctions
additives et les liens historiques.

La répétition SOL-06 reconnaît la contrainte Qualité validée qui correspond
à la version installée. Les vérifications d’achats exigent les colonnes
historiques par nom et laissent les migrations suivantes en ajouter.
La fixture renseigne des taux fictifs pour les sept centres de frais
introduits après le point de sauvegarde. Le rapport indique le nombre de
centres sans tarif avant de les renseigner. En service, les centres actifs
doivent disposer de taux applicables et sourcés propres à l’atelier.

## Loties matière et alternatives de nomenclature

Appliquer avant la nouvelle API les trois patchs du 7 décembre 2026, article_traceability, material_heat_lot et material_purchase_alternatives. Les colonnes sont nullables ou à défaut constant, sans déduction des numéros historiques. Les anciens lecteurs peuvent continuer à ignorer ces champs. Les verrous de schéma ont un délai maximal d’attente de cinq secondes. La création de l’index partiel sur les lignes reçues parcourt la table et bloque les écritures pendant sa création. Prévoir une fenêtre adaptée au volume. En cas de délai dépassé, reprendre le patch transactionnel hors charge.

Contrôler les droits de cerp_app, l’unicité article, propriétaire et coulée dans material_heat_lot, puis le rapprochement des lignes reçues et la copie des alternatives entre révisions. La table de références empêche la suppression d’une matière de remplacement utilisée. Le retour applicatif conserve ces données. Suspendre les nouvelles saisies avec un ancien client qui ignore les déclarations ou les alternatives. Ne supprimer ni les colonnes ni les associations enregistrées.

## Forfait de sous-traitance sur une ligne à une prestation

Appliquer `20261215_subcontract_z_flat_fee.sql` après `20261215_subcontract_wip_dispatch.sql`, avant la nouvelle API. Utiliser l’identité habituelle propriétaire des objets. Sous `db/patches/support`, exécuter d’abord le fichier de même préfixe terminé par `.preflight.sql`, puis celui terminé par `.verify.sql` après migration. Sauvegarder la base et suspendre les écritures. L’empreinte de la fonction 626 doit correspondre. L’attente d’un verrou est limitée à cinq secondes et chaque instruction à trente secondes. La table `subcontract_work_packages` est verrouillée en accès exclusif pendant la transaction. La contrainte, l’index partiel et la clé étrangère demandent de prévoir la lecture de cette table et un verrou sur `users`. En cas de dépassement, laisser la transaction s’annuler et reprendre hors charge.

Le mode initial PER_PIECE conserve tous les dossiers. Aucun départ, retour, justificatif ni prix existant ne change. Le calcul du plafond est une lecture avec les droits de l’appelant et une autorisation d’exécution pour `cerp_app`. Pour une ligne de sous-traitance active d’une unité éligible, la confirmation explicite FLAT_FEE conserve la quantité et le montant commerciaux et fixe un nombre entier de pièces à suivre. Sur un dossier déjà envoyé, cette confirmation exige la version lue du dossier et précède tout mouvement et toute réception. Vérifier sur copie la lecture du plafond, la confirmation et son rejeu, les départs et retours partiels, le contrôle qualité, les totaux du bon et le rapprochement d’une seule prestation.

Avant la première confirmation seulement, avec les écritures suspendues et une version applicative compatible, le script de même préfixe terminé par `.rollback.sql` restaure la fonction et retire les ajouts sous garde. Dès qu’un forfait est enregistré, conserver le schéma et les lectures compatibles. Privilégier un correctif en avant. Une reprise complète sur sauvegarde impose une décision explicite et un rapprochement des écritures intervenues depuis la sauvegarde.
