# Changelog

## En préparation · Flux atelier, livraison et temps

- Le suivi de pièce du planning relie la ligne de commande aux OF et aux opérations actives, à la couverture matière et aux sorties. Les droits de consultation limitent les informations renvoyées. Les simulations de panne et de sous-traitance conservent les engagements jusqu’à validation.
- La charge de découpe suit les bruts nécessaires. Le partage d’un brut entre deux OF impose des rendements entiers, des opérations compatibles et un cycle unique. La capacité du poste suit les transferts. Les rebuts et les lots finis restent propres à chaque OF.
- Les preuves de traçabilité rapprochent les longueurs coupées, les chutes et les restes utilisables. Les mouvements de barres, les compensations et les réservations respectent les quantités libérées et les versions de stock.
- Les documents d’atelier distinguent bruts et pièces. Les nouveaux BL retrouvent le plan de la version du lot si la pièce appartient au client du bon, y compris sans périmètre commercial renseigné. Les nouveaux certificats établis avant expédition l’indiquent sans présumer du statut actuel du BL. Les copies déjà archivées restent figées.
- Les changements de commande et les lancements relisent l’annulation après avoir verrouillé la commande. Un formulaire ouvert avant l’annulation reçoit une réponse 409 `COMMANDE_CANCELLED`, sans recréer de réservation.
- Les contrôles de préparation et de création des BL tiennent compte des autres brouillons. La révision d’une demande client et les envois d’AR contrôlent la version en cours. Les documents et les opérations sensibles restent soumis aux droits du compte.
- La vérification physique d’un sachet de livraison recoupe l’entrée d’OF, les quantités, la piste, l’affaire et la réservation sous verrou. Le numéro complet est conservé dans la vérification avec l’identité du lot. L’identification du lot par son QR reste disponible. La recherche distingue une correspondance historique prouvée du contrôle du prélèvement actuel.
- Les corrections d’heures conservent les pointages d’origine et la décision du responsable. Les compteurs de trajet et de repas tiennent compte des demi-journées travaillées, du profil à la date et des choix de la journée. Le relevé distingue les heures saisies et validées.

Avant démarrage, prévoir le [patch des journées et habitudes](docs/database-patches.md#habitudes-et-journées-de-travail) et vérifier les sauvegardes. Aucune reprise de l’historique de paie.

## 3.0.14 · 31 décembre 2026

- Les listes de commandes, les réservations et les alertes stock peuvent fournir les soldes et les unités utiles à la consultation mobile. Les positions incompatibles et les données incomplètes restent identifiables.
- Le retour d’une barre permet de rechercher un casier et de générer un PDF contrôlé de l’étiquette. Les demandes d’impression Brother du conditionnement et les accusés de la passerelle Windows sont enregistrés séparément. Appliquer le patch `20261230_packaging_brother_receipts.sql` avant la nouvelle API.
- Les contrôles de concurrence couvrent les prix de commande, l’attribution d’une offre matière, les propositions de réapprovisionnement, la gestion des emplacements, les référentiels et les éditions de tâches. Une valeur périmée impose une nouvelle lecture.
- Les déclarations kilométriques avec identifiant de reprise évitent une double création. Le véhicule peut être complété lors de l’envoi au responsable. La clôture d’une période et les décisions sur les trajets sont coordonnées en transaction.
- La liste des tâches accepte les filtres des compteurs. Les lectures de projet indiquent le droit de modification. Les changements de parent et les dépendances bloquantes sont vérifiés dans la transaction.
- Les nouvelles éditions d’OF utilisent le modèle 1.10. La réédition des anciens modèles garde leur présentation d’origine. Un signalement d’erreur peut conserver la référence de requête dans un champ dédié.

## 3.0.11 · 29 décembre 2026

- Traçabilité retrouve les OF terminés par numéro court et signale les recherches partielles. Les entrées de stock restent consultables avec les anciennes références de mouvement UUID.
- Le conditionnement tient compte des réservations existantes sans double déduction. Le lecteur contrôle le rang de chaque colis avant de proposer le lot.
- Les gammes attribuent les phases de dix en dix. La première Gestion matière est insérée en tête. Le dossier de préparation précise les choix matière autorisés.

## 3.0.9 · 28 décembre 2026

- Rétablissement des besoins composants des anciens OF de montage à partir de leur nomenclature figée. La réception réserve le lot au parent en conservant les écritures de stock existantes.

## 3.0.8 · 23 décembre 2026

- Les ensembles fabriqués à la commande créent les besoins de leurs sous-OF. Les composants conformes sont affectés à l’assemblage parent et son dossier peut être validé avec le droit de visa technique.

## 3.0.7 · 23 décembre 2026

- Un brut prédécoupé géré à la pièce peut être réservé sur la première phase d’usinage d’une gamme figée sans découpe. La réservation conserve le lot et les contrôles de disponibilité et de conformité.

## 2.1.100 · 22 décembre 2026

- Demande de matière client avec historique des envois. Rapprochement des pièces confiées, des pertes et des retours isolés en sous-traitance. Tolérance de démarrage et profil des lots client OLD.

## 2.1.99 · 22 décembre 2026

- L’OF peut être préparé sans fournisseur pour les prestations rattachées à une phase, y compris les procédés spéciaux et le brut fourni. Chaque bon engage son propre fournisseur. Les validations antérieures restent rattachées à leur règle.

## 2.1.98 · 22 décembre 2026

- Création et reprise des articles fabriqués avec les droits de l’application. Le verrou porte sur l’article sans exiger une mise à jour du marqueur de brouillon.

## 2.1.97 · 22 décembre 2026

- Liaison transactionnelle des articles en devis pour les créateurs habilités, unicité des consommables client et poste manuel d’assemblage. Ordre automatique et repère distinct. Réservation des reprises client OLD avec contrôle du mouvement initial et maintien des exclusions. Filtrage avant pagination et certificat facultatif à la création du procédé.

## 2.1.96 · 22 décembre 2026

- Création d’OF · La recherche de pièce ignore les espaces et tirets des codes et retrouve le code complet d’un article actif lié au client sélectionné. Les zéros initiaux sont conservés. Aucun changement de schéma.

## 2.1.94 · 21 décembre 2026

- Livraisons · Une production encore ouverte ne masque plus les lots libérés et réservés pour un départ partiel. La liste des affaires et le panier vérifient le stock physique, les dates de validité et la possibilité de sortie. Aucun changement de schéma.

## 2.1.93 · 21 décembre 2026

- Livraisons (#1829) · Le nouveau BL client v5 fige les informations de chaque ligne à l’expédition. Le document complet est transmis à la GED et réutilisé après contrôle des empreintes. Les éditions antérieures et les livraisons directes intersociétés conservent leur rendu.
- Assemblage · Sans repère, utiliser le rang fourni pour la position et le suffixe R sur le même plan. Les anciens clients qui fournissent le repère conservent la numérotation existante.
- Aucune migration.

## 2.1.92 · 21 décembre 2026

- Planning (#717) · Le statut annonce `combinedBoard`. La lecture `placement=board` réunit sur une même révision la file des phases non engagées et les créneaux de la période. Les contrôles de simulation et d’application restent inchangés.
- Les lectures du planning et de la programmation renvoient le code client. Les anciens champs de raison sociale des fiches et événements restent nuls. Le calcul de couleur continue de respecter les préférences.
- Méthodes et atelier · La finalisation d’une pièce rend sa version applicable et publie sa gamme complète dans la même transaction. Le programme ponctuel est transmis aux nouveaux OF. La disponibilité des phases précise les bonnes amont et l’identité de la pièce. Les affaires de livraison distinguent le reste client de la part de l’OF. Appliquer le [patch 20261221_programme_ponctuel](docs/database-patches.md#programme-ponctuel) avant de démarrer la nouvelle API.
- Matières · Les dimensions de section et la longueur du brut hors barre à découper sont vérifiées lors de la création ou de la prochaine modification. La recherche accepte aussi un diamètre précédé de Ø.

- Plans client · Indice et version proviennent du plan importé. La publication conserve les identifiants, recode les fiches et conserve les anciens codes. Les accords sur ancien indice sont contrôlés au lancement, en réservation et à l’expédition. Appliquer le [patch 20261221_client_plans](docs/production/plans-client.md) avant l’API et le Web associés.

- Portail et commandes · Le suivi par site ajoute plan, dates d’origine, fenêtres de fabrication, phase et état de livraison. Les listes internes exposent les dates de saisie, de besoin, d’AR et de livraison selon le type de commande. Le CSV de réponse CARCO ajoute un écart en jours et un contrôle de délai.
- Matière · Le retour d’une barre déplace son reliquat tracé par un transfert de stock. Appliquer le patch 20261219_material_bar_transfer_identity avant activation. La création MP accepte l’absence de numéros de lot de réception. La préparation OF conserve les exigences documentaires des versions historiques.

- Planning · En l’absence de couleur attribuée, Clayens VS apparaît en vert, Petercem en bleu et Exens Solutions en violet. Les préférences enregistrées restent prioritaires. Aucune migration.

- Stock · La recherche des articles et l’export CSV reconnaissent les nuances et leurs normes, les états, les procédés et les dimensions en mm. Les huit filtres de colonne se combinent avant pagination.
- `GET /stock/articles/material-facets` fournit les valeurs distinctes des fiches matière avec le droit de lecture du stock. La liste et l’export acceptent `nuance_id`, `etat_id`, `sous_etat_id`, `largeur_mm`, `epaisseur_mm`, `longueur_mm`, `hauteur_mm` et `diametre_mm`. Déployer l’API avant le Web. Aucune migration.

## 2.1.80 · 16 décembre 2026

- Contrôle des réceptions concurrentes et des justificatifs. Correction des valeurs client, des prix à zéro et des dates de projet.
- Compensation tracée des quantités déclarées en atelier avant un départ de sous-traitance. La clôture reste conditionnée au retour fournisseur.
- Migration 20261216_subcontract_reviewed_local_output avant activation de la revue. Conserver la fonction après la première compensation validée.

## 2.1.79 · 16 décembre 2026

- Estimation des achats avec journal en ajout seul, cohérence des éditions de bons fournisseurs, diagnostic des départs de sous-traitance, filtre des réservations de livraison et conflits de références de devis.

## Non publié

- Lot C04. Lecture des anciens dossiers OF, correction du calcul des durées lors d’une révision et des transitions de planning et de non-conformité. La reprise reste limitée aux pièces libérées et transférées.
- Les documents fournisseurs acceptent une exigence sans texte libre. Les nouveaux devis et documents de création présentent les montants et références utiles. Les documents déjà archivés restent inchangés.
- L’annulation d’un bon partiel conserve les réservations de la commande et impose une nouvelle vérification. La préparation contrôle l’AR avant la génération du dossier d’expédition.
- Une échéance déjà rattachée ne peut plus créer une seconde commande. La reprise d’une prévision annulée sans conversion préserve son historique. Les requêtes commerciales tiennent compte de la structure effective des bases.

- Ventes et finance. Contrôle du statut du client lors de la création et du premier lancement. Calcul par ligne sur le HT arrondi. Les soldes tiennent compte des règlements alloués, des acomptes et des avoirs. De nouvelles lectures sécurisées accompagnent les proformas.
- Atelier et logistique. Détail des bruts par matière, pointage commun facultatif, protection du montage et des compléments, traçabilité des traitements, réservations et prélèvements liés au départ. Les contrôles sont répétés au moment de la transaction.
- Portail. Les demandes conservent leurs décisions après un dépôt identique. Les lectures des promesses et des variations de délai sont filtrées par destinataire et par droit.
- Exploitation. Cinq patches PostgreSQL du 14 décembre 2026 complètent le socle Atelier. Consulter [la note de mise à jour](docs/recette/20261214-corrections.md) avant toute bascule.

- Atelier. La reprise reste plafonnée aux pièces libérées et transférées après tri. Les écarts isolés sont distingués des pièces en attente de contrôle. Les retours identifient le départ et les réceptions en stock conservent leur répartition pour l'impression.

- Atelier. Contrôle de couverture des bruts et complément, règles propres à la pièce et reprise des phases sélectionnées, traçabilité du tri des traitements, destinations et sachets de produits finis. Le [guide de déploiement](docs/atelier-20261214.md) décrit le correctif SQL préalable.

- Planning. La simulation manuelle engage uniquement les créneaux sélectionnés. Les phases internes peuvent se chevaucher sur des ressources distinctes dans l’ordre de démarrage de la gamme. Les dépendances explicites et la capacité s’appliquent.

- Gammes. Les opérations de microbillage, polissage et gravure laser peuvent être affectées aux postes habituels. Les centres Main-d’œuvre reçoivent un tarif de 40 €/h avec conservation des montants historiques.

- Planning. Une simulation ciblée peut déplacer un créneau explicitement choisi et conserve les autres engagements.
- Pièces techniques. La création enregistre le type de changement sélectionné. Le patch Gestion matière fixe les tarifs Main-d’œuvre et Découpe à 40 €/h et attribue le centre Découpe aux phases qui n’avaient aucun centre.

- Messagerie. Envoi d’une photo privée par message, conservée avec les droits de la conversation. Le patch additif est décrit dans la documentation de migrations.

- Livraisons. Une ancienne attente technique ou disponibilité partielle peut être levée à la lecture quand la ligne a un OF et que tous les OF non annulés de la commande ont un dossier validé, une gamme terminée et une réception complète. Les réservations et les contrôles du lot restent obligatoires.

- Livraisons. Une gamme terminée dont toutes les pièces bonnes ont une entrée en stock validée ne bloque plus les réservations dans les affaires et le panier de préparation, même si l’OF est encore en cours ou en pause. Le contrôle des lots reste obligatoire avant la création du BL prêt à expédier.

- Production. La liste des OF distingue les gammes terminées en attente de mise au stock des OF dont toutes les pièces bonnes ont une entrée validée. Le filtre s’applique avant la pagination.
- Production · Mise au stock des OF. La lecture et l’écriture vérifient la même unité de stock. Pour une unité vide, reprise de l’historique cohérent ou comptage en pièces pour une pièce technique liée sans historique. L’aperçu indique le besoin d’assemblage restant et la fin prévue de l’OF parent.
- Tablettes. L’annuaire accepte les demandes d’appairage par QR code confirmées par un superadministrateur. Chaque demande expire après cinq minutes.
- Pièces techniques. La création refuse une deuxième fiche pour la même référence de plan client, y compris si l’indice diffère ou si le plan était sans indice.
- Articles. Le prix de vente de référence peut être renseigné à zéro. Les prix inconnus restent vides et les modifications restent historisées.

- GED. La recherche par dossier métier et par affaire retrouve les documents rattachés aux modules autorisés. Les pièces de réception, de fournisseur et d’autocontrôle encore gérées par leur module renvoient à leur dossier d’origine.
- GED. Après l’enregistrement d’un PDF officiel, la base réveille le processus d’archivage. La file conserve l’ordre et la reprise périodique. Sur Test commune, le mode dédié permet d’archiver sans activer les autres tâches de fond.
- Réception de production. L’affectation aux reliquats lit le statut courant dans l’historique de la commande, y compris dans les bases où le champ historique d’en-tête a été retiré.
- Livraison. Le BL reprend la décision du contrôle conforme de la réception de production quand sa politique signée le permet. La commande passe à « Prêt à livrer » quand tous ses OF sont couverts. Une politique exigeant un contrôle dédié à l’allocation conserve cette exigence pour expédier.
- Réception de production. Une attestation visuelle et dimensionnelle conforme rend un nouveau lot disponible dans la transaction de réception. Un écart documenté ouvre une non-conformité et maintient les pièces indisponibles pour la livraison.
- Planning. Les propositions évitent les créneaux occupés en base par des OF absents du planning. Si un chevauchement est détecté à la validation, CERP demande de recalculer la proposition.

- Départ en sous-traitance. Une opération d’usinage sans plan figé peut être expédiée sans fiche manuscrite. Les plans d’autocontrôle figés restent exigibles et les justificatifs déjà enregistrés restent consultables.

- Annulation d’OF. Les réservations de matière inutilisées et propres à l’OF sont libérées avec leurs longueurs de barre. Les quantités physiques et les sorties enregistrées sont conservées. Un refus annule toute la transaction. Après annulation, fin ou clôture de l’OF, les réceptions matière restent en stock sans réservation automatique. L’historique précise pourquoi la matière reçue reste disponible.

- Atelier (#159). La file d’une machine repose sur les créneaux non annulés et non archivés du planning. Les tablettes mobiles disposent d’une vue globale paginée dans leur zone. Les OF sources d’un regroupement actif sont exclus du planning et de l’exécution individuelle jusqu’à dissolution.

- Découpe atelier (#159). Les plans de coupe sur barres réservées confirment la définition matière à la validation de l’OF ou à la réservation sur un OF figé. Un reliquat soldé reste tracé sans demander de motif si la coupe est conforme. La confirmation des reliquats de 150 mm et plus reste requise. Après débit, les bruts bons nets des corrections couvrent le besoin dans la tolérance atelier de 10 % arrondie à l’entier inférieur. Les phases suivantes restent limitées aux quantités réelles.

- Préparation des OF. Une ébauche fournie avec sa matière par le sous-traitant couvre le besoin de brut lorsqu’elle est rattachée à la première phase sous-traitée de l’indice. Les matières ajoutées à la gamme gardent leurs propres contrôles. Les dossiers déjà figés conservent leurs règles de validation.

## 2.1.46

- Le planning peut lire les états machines C-Pulse avec la session et le contexte d’entreprise CERP. Activation par environnement, sans migration PostgreSQL.

## CERP 2.1.45 · candidat API

- Le planning peut repérer les pointages ouverts du compte connecté via le tableau opérateur existant. Chaque segment garde ses identifiants d’OF, d’opération et de machine. La limite sur les suggestions ne restreint pas les pointages en cours.
- La simulation d’un OF conserve la charge des autres OF sans engager leurs créneaux. Le calcul industriel respecte les machines sélectionnées pour chaque phase et écarte les machines indisponibles.
- Le dépôt CARCO demande de choisir entre historiques et vues mensuelles. Pour une série d’instantanés datés sans vue mensuelle, il lit le dernier. Le reçu indique les feuilles écartées. Un dépôt partiel ne signale jamais les lignes absentes comme retirées. Les vues sans solde restant doivent être complétées avant transmission.
- La validation technique d’un OF peut activer sa pièce en brouillon sur les bases où le champ « En fabrication » est booléen. Elle conserve la compatibilité avec les anciennes colonnes numériques.

L’image API inclut le module qui détermine les migrations applicables. Cette livraison ne nécessite aucune nouvelle migration. La version de livraison se renseigne dans `CERP_RELEASE_VERSION`. La version npm du composant API reste indépendante.

## Notes antérieures

- Non publié — Liste des OF. Chaque ligne distingue la demande d’achat matière enregistrée ou en consultation, la commande fournisseur en attente et l’appel matière client envoyé ou annoncé. Une préparation automatique seule ne déclenche aucun de ces indicateurs. Les OF couverts conservent le numéro et l’état de validation de leur producteur, même quand un filtre masque celui-ci. Le calcul des quantités couvertes et les files de travail restent inchangés.

- Non publié — Appels d’offres matière. La saisie par palier accepte une date de livraison sans code article fournisseur. Les délais en jours restent valides et partent de la première réponse, dans le fuseau de Paris. L’attribution conserve séparément la date du besoin et la date promise. Les conditions déjà retenues restent figées.

- Non publié — Réception de traitement (#1699, #1702). Les retours affichent la commande fournisseur et distinguent, par origine, les autocontrôles retrouvés, les preuves manquantes et les départs historiques à faire vérifier par Qualité. Pour les nouveaux départs de traitement sans fiche papier, le besoin d’autocontrôle d’usinage est mémorisé avec le lot et l’opération lorsqu’il est établi. Une absence d’exigence tracée laisse en place les contrôles et certificats de retour. Aucun départ historique n’est créé ni modifié.

- Non publié — Découpe et atelier. Les aperçus de coupe et les dossiers reprennent le code de réception des barres quand il existe. Le plan détaille les longueurs par réservation active du besoin. La recherche accepte l’identifiant interne de l’OF, le scan conserve la phase et la limite d’affichage s’applique après filtrage et classement des candidats.

- UNRELEASED — La validation du planning mémorise les créneaux et affectations confirmés d’un OF. L’aperçu du plan de coupe distingue le stock réservé, la matière consommée, les quantités attendues et les réceptions en attente de libération.

- Commandes clients : le filtre multistatuts est appliqué avant le total et la pagination. Le filtre historique à un seul statut reste disponible.

- UNRELEASED — La liste des pièces techniques accepte les fiches historiques dont le champ « En fabrication » est vide. L’API renvoie `false` dans ce cas, comme sur la fiche individuelle.

- UNRELEASED : une gamme peut porter des machines autorisées, un temps de programmation et un drapeau d’amélioration par opération. Lors de l’enregistrement de la gamme, les OF existants encore en préparation conservent leur définition ou prennent la nouvelle selon le choix utilisateur. Le patch `20261119_gamme_atelier.sql` prépare les nouveaux centres et la trace du premier OF ayant validé la préparation après signalement.

- UNRELEASED : le skill de préparation des patches PostgreSQL accompagne désormais le dépôt backend. Les anciennes implémentations privées inutilisées de l’expédition et des accusés de réception ont été retirées. Les parcours actifs, exports et contrats HTTP restent identiques.

- UNRELEASED (#1566, port source CERP 2.0.89 du 17 novembre 2026) : le générateur commun d’aperçu/création matière omet les segments état et procédé absents (`etat_id: null`, `sous_etat_id: null`), sans libellé de remplacement ni séparateur vide. La nuance reste obligatoire et le résolveur refactoré conserve le rejet des référentiels inconnus avec le libellé Procédé. La version du composant backend reste indépendante. Aucune migration, recodification des articles existants ou activation de production.

- UNRELEASED (U17) : la dissolution d'un regroupement conserve les réservations historiques libérées et restitue les affectations par des réservations actives de remplacement, liées par une provenance immuable. Les preuves de transfert des barres conservent leurs identifiants historiques ; seules les nouvelles affectations ciblent les remplacements. Migration additive préparée dans les sources uniquement.

- Build: le builder Docker inclut le contrôle de cycle de vie des référentiels matière et son manifeste, déjà requis par `npm run build`. La vérification reste active dans l'image ; aucun changement de contrat, de migration ou de déploiement.

- UNRELEASED (#1562, U11) : les ressources Stock partagent des propriétaires dédiés pour les référentiels matière, les articles, les inventaires, les lectures consolidées, les documents, les ouvertures historiques, les corrections et les lots/qualité. Projection article, détection de colonne et réconciliation de production ont chacune une seule définition. Les exports publics, contrats et transactions restent conservés ; cette consolidation 2.0.86 reste non publiée.

- Tests: les preuves de création/liste des commandes et de liste des livraisons utilisent des instantanés historiques vérifiés issus de commits officiels publiés. Tous les cas et assertions restent conservés et ne dépendent plus d'objets Git locaux absents d'un clone ou d'une archive source.

- UNRELEASED (#1562): les dix operations Magasins/Emplacements sont regroupees dans leur proprietaire Stock ; le noyau des mouvements partage un seul proprietaire de persistance et les filtres/tri partagent un seul proprietaire de requete. Les contrats, corps SQL, transactions et exports historiques restent conserves. Aucune migration ni livraison.

## En préparation — Workflow transactionnel des commandes client (U11)

- Les transitions de statut, checkpoints, actions, blocages/reprises, notifications et invalidations temps réel des commandes sont regroupés dans `commande-workflow.repository.ts`, derrière les exports historiques de `commande-client.repository.ts`.
- Les verrous, transactions, idempotence, écriture d'événement/audit et outbox restent dans le même ordre. Aucun droit, contrat API, visa Qualité OF, SQL, migration ni déploiement ne change. Voir [le propriétaire workflow](docs/architecture/u11-customer-order-workflow.md).

## En préparation — Inventaire des points d’entrée de compatibilité U13 (#1526)

- Le registre de cycle de vie distingue maintenant le routeur natif courant du runtime EC capturé : ce dernier importe et monte réellement l’adaptateur de référentiels matière, tandis que les deux middlewares historiques restent présents sans preuve d’activation. La suppression demeure interdite tant qu’un runtime cible et ses points d’entrée opérationnels n’ont pas été revus.

## Unreleased

- Test: retained the six affected source-contract cases while checking the actual Stock and Production owners through complete AST declarations; removed a leftover unused Stock facade import.
- Refactor: isolated the full delivery-detail read aggregate (header, lines, allocation provenance, documents, proofs, and events) behind the existing public export. Header reads remain shared with transactional writers; their locks, capability checks, and cache ownership are unchanged.
- Refactor: grouped consolidated inventory, balances, analytics and movement-list reads under one Stock reporting owner, preserving SQL and public exports. Customer-code SQL projection now has one shared lower owner; historical source guards retain their cases across the extraction.
- Refactor: isolated the delivery-list read model behind the existing delivery repository export while preserving its SQL, pagination, allocation scopes, and invocation-time pool binding.

## En préparation — Lectures de liste des commandes (U11)

- La liste des commandes, ses filtres paramétrés, sa liste blanche de tris et sa pagination partagent un propriétaire de lecture, derrière l'export historique. Le pool reste résolu à l'appel ; aucun droit, contrat API ou propriétaire de transaction ne change.
- Les lectures de détail avec leurs inclusions et compatibilités de schéma sont suivies séparément. Voir [les propriétaires de lecture](docs/architecture/u11-customer-order-read-models.md).

## En préparation — Lecture détaillée des commandes (U11)

- La lecture agrégée des commandes et ses six inclusions facultatives partagent un propriétaire de lecture, derrière le même export public. Les requêtes et projections historiques sont conservées ; le pool reste résolu à l'appel.
- La couverture caractérise les 64 combinaisons d'inclusions et les frontières d'erreur, sans déplacer les droits ni les transactions de mutation. Voir [le propriétaire de détail](docs/architecture/u11-customer-order-detail-read.md).

## En préparation — Lecture détaillée des commandes client (U11)

- L'agrégat de lecture `repoGetCommande` et ses six inclusions optionnelles sont détenus par `commande-detail-read.repository.ts`, derrière la signature publique historique de `commande-client.repository.ts`.
- Les requêtes SQL, ordre des paramètres et résultats, associations contrat/legacy, repli de colonne de rôle et conversions d'identifiants restent inchangés. Aucun endpoint, droit, service, base ou déploiement n'est modifié.

## En préparation — Lectures documentaires des livraisons (U11)

- Les recherches de métadonnées, de lien BL-document et de chemin de stockage des pièces jointes sont détenues par `delivery-document-reads.repository.ts`, derrière les mêmes exports de compatibilité de `livraisons.repository.ts`. L'ajout et le retrait restent dans la façade transactionnelle qui verrouille le BL, coordonne le transfert de fichier et écrit l'événement de livraison.
- Les requêtes, signatures, comportements d'absence et contrôles de lien restent inchangés. Aucun endpoint, droit, SQL métier, base, fichier utilisateur ou déploiement n'est modifié.

## En préparation — Séquence transactionnelle de création de commande (#1529)

- Les écritures transactionnelles de création et de brouillon de commande sont regroupées dans un propriétaire dédié, derrière les exports historiques de la façade. Les signatures publiques, le propriétaire de transaction, l’upload, la réconciliation, les erreurs et les effets différés restent inchangés.
- Une preuve structurelle compare les corps déplacés à la base `37c6c5bfed76de85add3fc7e7ba73607750b18ba` et vérifie que le nouveau propriétaire ne rejoint pas la façade par les imports statiques. Aucun déploiement n’est inclus.
- Les fonctions importées de création restent résolues au moment de leur appel : l'import d'un autre parcours ne capture pas leurs exports prématurément. Une régression exécute la liaison réelle et vérifie cette chronologie.

## En préparation — Contrat versionné de contexte entreprise (#1521)

- Le DTO public `/entreprises/context` possède un artefact v1 propriétaire et des fixtures comparées au producteur réel, distincts du contexte serveur contenant les identités de compte et Directory ; aucun nouveau parseur n'est ajouté au retour du runtime.
- Les réponses LEGACY, COMMERCIAL et INDUSTRIAL, les refus de contexte/environnement et la protection contre les références inter-entreprises sont couverts sans modifier l'authentification, les droits ou les en-têtes existants.

## En préparation — Catalogue de migrations isolées U01 (#1523)

- Le runner de migrations sépare désormais la sélection à appliquer (`--patch-dir`) du catalogue complet utilisé par les gardes d'applicabilité (`--inventory-dir`). Par défaut, les deux répertoires restent identiques, sans changement du comportement de production.
- La recette isolée applique toujours un seul fichier temporaire dans l'ordre de dépendance canonique, mais fournit l'inventaire complet aux contrôles GED Métrologie. Un catalogue incomplet ou dont le fichier sélectionné ne correspond pas refuse l'opération ; aucune règle GED, écriture de ledger ou SQL immuable n'est contournée.

## En préparation — Frontière dépôt impression des livraisons (#1522)

- La lecture du statut d'impression et la réémission transactionnelle de l'effet d'impression sont isolées derrière les exports historiques de `livraisons.repository.ts`. Les requêtes SQL, paramètres, erreurs, audit, événement temps réel et ordre `BEGIN`/`COMMIT` restent inchangés ; aucun endpoint, droit, règle métier, base ni déploiement n'est modifié. Voir [l'architecture](docs/architecture/u11-delivery-printing-repository.md).
- L'écriture d'événement de livraison est désormais détenue une seule fois par `delivery-events.repository.ts`, partagé par la façade et le propriétaire d'impression ; les invalidations temps réel et la déduplication restent inchangées.

## En préparation — Cycle de vie de la compatibilité matière (#1526)

- Un manifeste et une garde réellement exécutée au build conservent l’adapter matière et ses deux exports source/compilés. Les faux exports commentés, membres manquants et retraits sans nouvelle revue sont refusés ; aucun code runtime, droit, SQL ou montage n’est changé.
- Le retrait reste conditionné à un remplacement natif vérifié sur le runtime cible, à une recette authentifiée sans adapter et à une revue identifiant les sources exactes. L’absence d’import dans l’assemblage source courant ne suffit pas à conclure sur les autres runtimes.

## En préparation — Fidélité OpenAPI des référentiels matière et préparation OF

- La couverture d’inventaire des routes et la précision des schémas sont maintenant comptées séparément : les wrappers génériques restent explicitement classés et ne produisent plus un faux « 100 % précis ».
- Les contrats prioritaires couvrent les capacités, nuances, états et sous-états matière, ainsi que lecture, modification, soumission et validation de la préparation technique d’OF. Les formes sont dérivées des validateurs, contrôleurs et consommateurs existants ; les sections ouvertes restent signalées comme partielles.
- Aucun endpoint, payload runtime, SQL, règle d’accès, Planning ni règle de validation Qualité OF n’est modifié. Voir [l’architecture](docs/architecture/openapi-schema-fidelity.md).

## En préparation — Noyau transactionnel des mouvements de stock (#1512)

- La création et la comptabilisation des mouvements de stock sont isolées derrière la façade historique ; les répartitions de réception utilisent directement ce noyau tout en conservant le même propriétaire de transaction. Aucun contrat, droit, SQL ou effet métier n'est modifié. Voir [l'architecture](docs/architecture/stock-movement-core.md).

## En préparation — Ordre de montage HTTP et compatibilité de rôles (#1515)

- Les groupes de routeurs Express à préfixes concurrents déclarent désormais leur ordre effectif, sans modifier les chemins, gardes, méthodes ou rôles. Les routes publiques restent avant l'authentification et les routes métier après le gate de module.
- Les compatibilités de rôles Production et Qualité partagent une normalisation inchangée ; les capacités OF, les règles Qualité et Planning restent hors de ce lot. L'inventaire OpenAPI refuse les montages déclaratifs non statiques au lieu de perdre des opérations.
- Les scénarios Express vérifient les collisions, les 401/403, les autorisations historiques et les grants de module délégués. Aucune migration ni livraison de production n'est incluse. Voir [l'architecture](docs/architecture/route-mount-order.md).

## En préparation — Modèle de lecture des réceptions de production (#1509)

- Les lectures de contexte de réception et de traçabilité OF sont extraites derrière la façade existante, sans modifier les routes, réponses, droits, SQL, transactions, réservations, audit ou temps réel. Le cycle transactionnel Stock/Production/pistes de réception reste explicitement hors de ce lot. Voir [l'architecture](docs/architecture/production-receipt-read-model.md).

## En préparation — Lecteur jetable pour la recette temps réel (#1506)

- Le seed SOL-05 protégé ajoute un compte non-superadmin limité au module Clients pour la recette à deux utilisateurs. Les comptes négatifs, dont E2E_SALES, restent fermés. Les gardes de base locale jetable sont couvertes par une régression ; aucun contrôle d'autorisation de l'application ni schéma métier n'est modifié.

## En préparation — Résolution partagée des unités Stock (#1503)

- Les résolutions d'unités de Stock, Livraisons, Qualité et des réceptions de production partagent une primitive utilisant la transaction de l'appelant. Chaque module conserve ses valeurs par défaut, ses statuts et messages d'erreur, ses requêtes et ses types de retour ; les politiques sont couvertes par des régressions dédiées. Voir [l'architecture](docs/architecture/stock-unit-resolution.md).

## En préparation — Réconciliation de la préparation #1834 (3f590a01)

- Source originale : feat(production): configure reusable workstations and explain planning blockers (#1834). Les éléments de livraison et gardes plus récents restent conservés. Aucun déploiement de cette consolidation.

## En préparation — Réconciliation de la préparation #1836 (04e52afe)

- Source originale : fix(production): validate material stock and separate treatment purchasing (#1836). Les éléments de livraison et gardes plus récents restent conservés. Aucun déploiement de cette consolidation.

## En préparation — Réconciliation de la préparation #1836 (5ad9f3bd)

- Source originale : docs(release): record approved procurement guard and API promotion (#1836). Les éléments de livraison et gardes plus récents restent conservés. Aucun déploiement de cette consolidation.

## En préparation — Réconciliation de la préparation #1836 (2bb50a95)

- Source originale : chore(db): qualify the immutable procurement completion patch (#1836). Les éléments de livraison et gardes plus récents restent conservés. Aucun déploiement de cette consolidation.

## En préparation — Réconciliation de la préparation #1836 (2f58ded3)

- Source originale : feat(procurement): prepare OF purchase forecasts and follow conforming output (#1836). Les éléments de livraison et gardes plus récents restent conservés. Aucun déploiement de cette consolidation.

## En préparation — Planning de l’OF complet et achats liés (#1835)

- Réconcilier les routes et transactions de préparation fournisseur et de simulation de toutes les opérations du dossier, en conservant les engagements et les contrôles de ressources.
- Conserver les couleurs client, l'éligibilité des dossiers et les contrats plus récents de la consolidation. Aucun déploiement de ce lot.

## En préparation — Réconciliation de la préparation #1833 (97cdc72c)

- Source originale : feat(gammes): expose canonical preparation issues per operation (#1833). Les éléments de livraison et gardes plus récents restent conservés. Aucun déploiement de cette consolidation.

## En préparation — Réconciliation de la préparation #1833 (7f80413d)

- Source originale : fix(production): validate and publish a complete dossier in one action (#1833). Les éléments de livraison et gardes plus récents restent conservés. Aucun déploiement de cette consolidation.

## En préparation — Réconciliation de la préparation #1833 (f9d17be5)

- Source originale : fix(planning): require completed OF preparation before scheduling (#1833). Les éléments de livraison et gardes plus récents restent conservés. Aucun déploiement de cette consolidation.

## En préparation — Réconciliation de la préparation #1833 (6b15d947)

- Source originale : feat(methodes): make attachments reversible and calculate route profitability (#1833). Les éléments de livraison et gardes plus récents restent conservés. Aucun déploiement de cette consolidation.

## En préparation — Réconciliation de la préparation #1833 (710a6b2b)

- Source originale : fix(methodes): support two finishes per phase and cap raw materials (#1833). Les éléments de livraison et gardes plus récents restent conservés. Aucun déploiement de cette consolidation.

## En préparation — Réconciliation de la préparation #1833 (1bf835bc)

- Source originale : fix(methodes): link purchases to route operations and apply finish title (#1833). Les éléments de livraison et gardes plus récents restent conservés. Aucun déploiement de cette consolidation.

## En préparation — Identités des familles de finition (#1831)

- Conserver le code de famille attribué par le serveur et son nom diminutif partagé ; vérifier la famille de finition lors des aperçus et confirmations.
- Réintroduire la migration immuable requise par le dossier OF #1833 et ses supports de vérification. Aucun script n'est appliqué à la production par cette consolidation.

## En préparation — Dossier OF choisi et préparation (#1833)

- Conserver le dossier technique choisi pour chaque OF, y compris pour les anciennes entrées AUTO : aucune révision technique ne déplace automatiquement cette sélection.
- Compléter les achats et la préparation sans créer de révision ; exiger confirmation et motif pour un nouveau plan client.
- Conserver les règles de droits, les instantanés figés et les références historiques. Les migrations ciblées restent des sources de livraison ; elles ne sont pas appliquées à la production par cette consolidation.

## En préparation — Modification et archivage des PT (#1837)

- Obtenir ou créer atomiquement le dossier de travail au même plan/indice, avec droit de modification et protection des pièces archivées.
- Remapper achats, opérations, finitions et besoins d'outillage lors du clonage ; conserver les nomenclatures et documents historiques compatibles.
- Archiver sans renommer ni supprimer les références. Les clones de reconfiguration conservent la transaction appelante et ne modifient aucun OF existant.

## Préparé — Consolidation complète et régressions (13 novembre 2026)

- Réconciliation dev/main/2.0.84, reconfiguration articles transactionnelle et conservation des OF existants.
- Couleurs client partagées, édition OF 1.9 et contrôle des octets historiques de l'édition 1.8.
- API native d'acceptation des relations CRP, gardes profil/module, prévalidation des clés de reprise et image reproductible avec zlib corrigé.
- Détails et preuves : `docs/testing/complete-main-integration-20261113.md`.

## Prepared — Nuance library (#1839, ERP baseline 2.0.84)

- Four optional standard designations with a required populated title on new identities; searchable correspondences and stable historical workshop codes.
- Atomic validation/audit and normalized database uniqueness, including inactive and concurrent writes. Additive migration preserves original IDs, article/state links and density; unclassified historical codes remain explicitly LEGACY.
- Migration preflight/verification, non-destructive rollback guidance, OpenAPI details and isolated PostgreSQL regression harness. No production migration/deployment. See [runbook](docs/http/nuance-library-1839.md).

## Préparé — Baseline 2.0.84 et fiabilité des contrats (13 novembre 2026)

- Catalogue statique versionné des clés d’invalidation temps réel et contrôle de fraîcheur en lecture seule ; les branches conditionnelles Qualité sont couvertes sans exécution du code, et aucun site statique ne reste non résolu. Les payloads et producteurs runtime sont conservés. Le budget CI est borné pour limiter la contention sans modifier les assertions.

- Les tests de création des sous-états couvrent le texte Informations multiligne et la valeur absente, avec le contrat SQL à cinq paramètres. Les cas existants sont conservés.
- Documentation explicite de la paire source 2.0.84 et des limites de provenance du runtime composite ; aucune modification de production.


## 2026-11-12 — Informations des sous-états matière

- Les sous-états proposent un paragraphe facultatif `informations`, conservé à la création, à la modification et dans les listes. La limite est de 10 000 caractères ; un texte vide est stocké à `NULL`.
- Les API natives et la compatibilité EC partagent ce contrat, sans modifier les propriétés des nuances ou états ni l’autorisation existante.
- Le patch additif de colonne nullable et sa contrainte sont idempotents et validés sur PostgreSQL 17 isolé. Après autorisation explicite, ils ont été appliqués en CRP et EC, Test puis Production, avec sauvegarde et vérification de conservation des valeurs existantes. L’API VPS et l’API native CRP partagent la même base Production ; le patch n’a pas été appliqué en double.

## Préparé — Référentiels matière éditables

- Les nuances, états et sous-états matière disposent de PATCH atomiques auditables : code, désignation, statut et les seules propriétés propres au référentiel peuvent évoluer sans modifier les relations historiques.
- Les doublons de code normalisé retournent `409`, une cible absente `404`, et les écritures utilisent exactement la même autorisation que les créations d'articles ; le contrat de capacités permet à l'interface de rester fermée par défaut.
- Un sous-état peut désormais être créé ou rendu sans désignation : la compatibilité de la colonne historique non nulle est conservée en stockant une chaîne vide. `unite_achat` reste compatible côté API, mais n'est pas un défaut de longueur d'approvisionnement.

## Préparé — Sous-états matière autonomes

- Les sous-états matière peuvent être créés sans état parent tout en conservant les rattachements historiques existants.
- Le patch de schéma rend le lien parent facultatif et protège les codes des sous-états autonomes sans réécrire de données ni modifier l'index des entrées historiques.
- Contrôles ciblés : route de création, typage et build/OpenAPI.

## 2.0.34 — Entreprises autorisées depuis la gestion des comptes
## Livraison CERP 2.0.52 — modèle MD07-E et programmation par opération (3 novembre 2026)

- Le champ Type (variation) lit la variante physique `part_variant` des décisions de préparation de la révision ; il ne dérive jamais du type de changement Évolution/Modification. Les décisions et documents des OF figés sont préservés.

- Génère un classeur Excel MD07-E avec l’identité de l’OF, l’indice et la version. Les champs sont écrits comme texte, le modèle garde ses zones d’impression et n’est jamais une preuve de conformité.
- Enregistre les estimations de programmation par opération de fraisage/tournage avec contrôle du dossier, de la révision et de l’empreinte de l’opération. Un OF annulé, planifié ou figé refuse la modification.
- Autorise la préparation des conditions industrielles d’un contrat brouillon et détecte les modifications concurrentes depuis la fiche client. Cela n’active pas le contrat.
- Deux routes authentifiées ajoutées à l’inventaire HTTP ; aucun patch de base nécessaire. Livraison fondée sur les vérifications ciblées déjà réalisées, sans relance de la campagne complète à la demande du responsable.

## En recette — commandes ouvertes et dépôts CARCO

- Une ouverture sur contrat actif conserve le numéro du cadre, la version du contrat et l’auteur. Les ouvertures simultanées retrouvent le même dossier. Les appels fermes et les OF suivent leurs circuits existants.
- Les dépôts CARCO internes et portail partagent le même contrôle des versions. L’ADV peut confirmer le contrat des lignes ouvertes sans référence et qualifier la nature d’une échéance identifiée. Le portail vérifie le client, le compte et le site avant chaque dépôt.

## En recette — préparation de l’ordre de fabrication (#1498)

- La validation technique exige le rôle Qualité. Le serveur vérifie le visa et conserve l’auteur dans l’OF.
- La fiche d’autocontrôle de la révision a priorité sur un modèle historique identifiable. Le PDF applicable peut accompagner le dossier atelier sans génération d’un second document.
- Les retours d’amélioration de la pièce restent consultables au fil des révisions et des OF. Le support de préparation imprimé indique le motif lorsqu’un scan applicable existe.

## En recette — relevés CLAYENS et annulation des commandes

- L’ADV conserve les versions par client et site, voit les soldes et les livraisons déclarées et examine les échéances ambiguës sans les apparier par date. Une transmission partielle conserve les lignes à qualifier.
- Le calcul d’une révision utilise les rattachements commerciaux vérifiés. La préparation d’un appel ferme peut consommer sa prévision dans le registre contractuel natif.
- La liste respecte l’état annulé et l’annulation retire les étapes ouvertes. Le dépôt répété d’un PDF de commande conserve un seul lien pour le même contenu.
- Le projet de retour CSV sépare la confirmation source et les promesses CRP enregistrées. La mise en service chez le client reste conditionnée à la recette ADV.

## Candidat du 2 novembre 2026 — demande et atelier

- La fiche commande affiche la chronologie et retire le panneau latéral de rôle. La secrétaire prépare le document depuis l’onglet AR. CERP vérifie la préparation et les créneaux des OF avant la génération et l’envoi d’un AR. Une commande servie directement sur stock exige la couverture du solde.
- Pour un appel ferme sous contrat dont la cible mensuelle est échue, Planning sépare le reste à livrer du manque après stock et encours. Il propose un créneau après gel et distingue fin de fabrication et réception estimée. Une donnée manquante renvoie le dossier en arbitrage.
- Les Achats peuvent saisir une estimation de retour de traitement. Planning indique le risque sur la date de besoin, sans ajouter de stock disponible. Le module d’accès fournisseur est préparé et fermé par défaut.
- L’adaptateur Vision lit le solde et l’unité des anciens tableaux. Les clés absentes ou ambiguës passent en revue. Voir le [rapport de recette](docs/release/DEMAND_PILOT_20261031_20261101.md) et la [qualification des quatre programmes historiques](docs/release/VISION_FOUR_CYCLE_RETROSPECTIVE_20261102.md).

## Préparé — pilote de demande, preuves portail et sandbox fournisseur (2026-10-31/11-01)

- Imports de demandes, décisions, contre-propositions, brouillons fermes, files d'AR et propositions industrielles sont séparés des commandes ERP et restent idempotents ; aucun import ne crée à lui seul un OF, une commande, une réservation ou un AR.
- Le portail client est borné aux contrats et sites explicitement liés. Les preuves de réception et d'échéance de départ sont append-only ; aucune échéance n'est inférée.
- Le sandbox fournisseur est exclusivement local/test, fail-closed, et ses routes métier exigent un JWT à audience dédiée. Il ne vaut ni activation du portail fournisseur ni publication Production. Le pilote de quatre semaines n'a pas été exécuté.
- Ordre des migrations et état de qualification : `docs/release/DEMAND_PILOT_20261031_20261101.md`.


## Charte commune des PDF — #1442

- Tous les nouveaux PDF de données reprennent la structure OF / Clients, Inter incorporée et la couleur du module ; filigranes, mentions et pagination conservés.
- Archives existantes et anciens jobs gardent leur présentation. Les nouvelles éditions portent une identité de rendu explicite et les reprises idempotentes restent stables.
- Fiche technique : code client métier résolu par sa relation et identifiants internes retirés des champs visibles.


## Commandes sans visa technique redondant — #1439

- Les commandes passent au contrôle OLD/NEW puis au lancement ; la préparation et la validation techniques restent dans les OF.
- Les anciens checkpoints techniques sont retirés avec un événement et un historique de reprise, sans visa humain fictif. Blocages, affectations et notes sont conservés ; les OF déjà créés ne sont pas recréés.
- Contrat généré et parcours de création/duplication alignés, sans changement de schéma.

## Publication documentaire automatique — #1436

- Tous les dépôts GED et nouvelles versions deviennent applicables après verdict antivirus sain et sortie de quarantaine, dans la transaction du dépôt.
- Le verdict doit correspondre aux octets exacts ; les gels, consignations, droits sur les rattachements et anciennes versions sont conservés.
- Une publication automatique est identifiée dans le journal sans inventer une approbation humaine. Les validations métier restent distinctes.

## Documents Clients / plans PT — #1432

- Nouvelle édition `client-profile-pdf-v3` : bleu Commerce, Inter embarquée, logo client GED, TVA française espacée et pagination mesurée.
- Les anciennes éditions gardent leur rendu ; les nouvelles versions mettent à jour le titre courant GED tout en conservant les noms et octets historiques.
- Le détail PT affiche le code canonique du client lié, comme la liste, au lieu d’une ancienne valeur dénormalisée.
- Réémission avec révision serveur contrôlée et nouvelle édition documentaire, sans altérer les archives initiales.

## Préparé — Destinataire des AR de Test et résilience PostgreSQL (#1415, #1416)

- En base Test, les AR clients sont transmis uniquement à l’adresse du compte actif qui confirme l’envoi, résolue côté serveur. Une adresse absente ou invalide bloque l’appel au fournisseur ; l’historique conserve le destinataire réel et l’objet Test. Les destinataires Production et les autres flux email sont conservés.
- Les connexions PostgreSQL empruntées au pool conservent un écouteur d’erreur avec journalisation minimale. Les échecs de requête, les annulations et la destruction des connexions perdues gardent leur comportement transactionnel.

## Préparé — Paramétrage ERP délégué (#1412)

- Droit nominatif `parametrage-erp`, modifiable dans la matrice de comptes, pour le démarrage, l’expédition et les références. Les écritures exigent un MFA récent ; la gestion des comptes conserve sa garde SuperAdmin.
- La configuration de l’entreprise conserve son annuaire commun et vérifie les droits Production actuels par réponse privée signée, depuis Production comme depuis Test.
- Les listes d’accès affichent l’identifiant canonique de l’annuaire lorsque le nom local est technique. Déploiement et données de catalogue à coordonner ; aucun changement de schéma.

## 2.0.15 — Compte et droits communs à toutes les bases (#1407)

- L'approbation active Production et Test ; les autres bases Test enregistrées reprennent le compte, ses fonctions et son statut SuperAdmin réel. Un blocage explicite demeure prioritaire et une inscription Test seule ne donne aucun accès Production.
- Mot de passe, PIN et facteur MFA restent dans l'annuaire commun. Une installation appairée par l'autorité Production fonctionne sur les bases enregistrées, avec défis et sessions liés à leur base cible.
- Les modules et capacités sensibles courants sont lus auprès de l'API Production par appels privés signés, puis projetés avant l'autorisation Test. Une révocation est reprise ; une source indisponible produit une erreur temporaire 503.
- Aucun changement de schéma. Conserver l'annuaire PIN-v2, ses clés et ses facteurs lors de toute intervention. Qualification et livraison : `docs/testing/common-accounts-1407.md`.

## 2.0.14 — Identification tablette par PIN seul (#1403)

- Résoudre le compte depuis un PIN unique dans l’annuaire partagé, sur tablette appairée uniquement. Les administrateurs conservent le défi MFA ; les droits métier restent ceux du compte.
- Protéger la recherche par HMAC indexé et le vérificateur par bcrypt avec dérivation séparée. Refuser les collisions, limiter les tentatives et conserver les sessions web/Electron lors d’une révocation du PIN tablette.
- Conserver les échecs pendant quinze minutes même après un PIN valide : connaître son propre code ne permet pas de contourner la limite de cinq échecs par tablette. Les connexions valides ne consomment pas ce quota.
- Migration additive de l’annuaire et procédure de réenregistrement/rotation préparées. Aucun PIN réel, appareil ou service de production n’est modifié par ce lot de développement.

## 2.0.13 — Cumul de toutes les fonctions du catalogue (#1372)

- L'approbation des demandes, la création et l'édition administratives acceptent toutes les fonctions attribuables ensemble. La borne de validation suit la taille du catalogue et ne bloque plus une sélection dépassant 20 fonctions.
- Le contrat OpenAPI décrit les fonctions attribuables et le catalogue distinct des fonctions principales. La fonction principale reste cochée et compatible avec le stockage existant ; modules explicites, SuperAdmin, MFA et audit conservent leurs contrôles.
- Qualification de livraison : le Vite utilisé par Vitest passe de 7.3.6 à 7.3.7 dans les deux lockfiles pour corriger GHSA-587h-7wmj-h5pm ; aucune dépendance de production ne change.
- Qualification locale et limites de livraison dans `docs/testing/account-request-functions-1372.md`. Aucun déploiement ni migration n'est inclus.

## Préparé — Couleur client commune au planning et aux OF (21 octobre 2026)

- Couleur pastel commune à l’atelier, enregistrée sur le client et modifiable par un utilisateur habilité à planifier ; écriture auditée, rouge réservé aux problèmes.
- Les nouveaux OF (gabarit 1.9) figent cette couleur en fond de la case « Client et documents ». Les textes, mesures, pages et éditions archivées 1.4 à 1.8 sont conservés.
- Migration additive `20261021_shared_planning_client_color.sql` à appliquer avant le backend ; aucun changement de base effectué par ce lot local. Voir `docs/planning-client-color.md` pour l’intégration et la reprise des anciennes préférences.

## Préparé — Reprise native des encours CLIPPER et Excel (#167)

- Préparer un OF brouillon à partir d'une cohorte physique constatée, avec version technique publiée, demande native précise et checkpoints d'avancement. La reprise d'une phase commencée sans pièce produite conserve cette réalité sans inventer de temps passé.
- Conserver les matières déjà utilisées dans des checkpoints immuables et les projeter avec l'origine `CUTOVER_OPENING`, sans créer de mouvements, réservations ou pointages historiques. Les besoins futurs restent soumis à la préparation normale.
- Vérifier côté serveur les correspondances, les reliquats, les preuves, l'unité et la propriété. Les sources incomplètes restent en préparation ; la qualification intégrée, les migrations et la publication du candidat restent à effectuer.

## Préparé — Disponibilité du temps réel avec annuaire partagé (#1388)

- Le canal Socket.IO applique la même frontière que l’authentification HTTP : une session explicitement refusée ou périmée par l’annuaire est révoquée ; une indisponibilité technique ferme seulement le transport avec une demande de reconnexion.
- Les erreurs transitoires de l’annuaire ou de la lecture d’autorisation ne déclenchent plus l’événement de révocation de session consommé par les clients web et Electron. Les raisons de déconnexion sont journalisées dans une liste fixe, sans jeton ni donnée personnelle.
- Correctif sans migration, modification MFA, durée de session, habilitation ou changement de flux métier. La qualification locale ne permet pas d’attribuer rétrospectivement un incident utilisateur à l’annuaire.

## Préparé — Harmonisation PDF par module (19 octobre 2026)

- Couleurs Production, Commerce, Qualité, Stock et Système appliquées aux PDF et rapports, avec logo CRP conservé. Encadrés et bandeaux légèrement arrondis ; dimensions, informations, positions, polices et sauts de page conservés.
- Gabarit OF 1.8 et habillage des nouvelles archives versionnés ; les éditions historiques gardent leur rendu. Aucun changement de données, de schéma ou de règles métier.
- Inventaire, comparaisons de géométrie, contrôles couleur/gris et limites de qualification : `docs/pdf-module-style-20261019.md`. Lot local à intégrer avec le frontend, sans déploiement direct.

## Préparé — Retrait des comptes locaux historiques (#1378)

- Les comptes locaux historiques marqués explicitement comme retirés n'apparaissent plus dans les listes Administration et contrôle d'accès. Le marqueur est versionné et strict : seul `cerp_account_retirement.schema_version` numérique à `1` s'applique.
- Les indicateurs de comptes et les nouvelles revues d'habilitation excluent les identités retirées, en conservant les revues et statistiques de connexion historiques.
- Les consultations et mutations administratives ordinaires refusent un compte retiré, y compris invitation, réinitialisation de mot de passe, récupération et avatar. Les identités, journaux et relations métier historiques restent conservés.
- Aucun schéma, secret, paramètre CORS ou déploiement n'est modifié par ce lot. L'opération de retrait sur les comptes non liés à l'annuaire reste séparée et soumise à son contrôle opérateur documenté.

## Préparé — Accès aux référentiels et administration (#1341)

- Les deux lecteurs historiques de conditions de paiement et comptes de vente sont accessibles depuis un module Clients ou Devis explicitement accordé. Cette exception porte sur les deux GET exacts ; elle n'accorde ni les autres routes Devis ni des écritures supplémentaires.
- Le centre de données de référence exige le statut SuperAdmin confirmé en base, y compris pour lire ses capacités. Le SuperAdmin conserve toutes les capacités sans dépendre de son intitulé de poste ; les mutations suivent la même exigence de MFA récente que l'administration.
- Qualification et livraison coordonnées avec le frontend ; aucun changement de flux métier, de données ou de schéma dans ces compléments.

## Préparé — Réponses MFA de l'annuaire partagé (#1341)

- Renvoyer les erreurs MFA connues avec leur statut et un message public constant : code invalide (401), facteur temporairement verrouillé (423), défi expiré ou périmé (400). Une erreur annuaire inconnue reste une erreur serveur sans détail interne.
- Conserver la validation du facteur, le contrôle anti-rejeu et les limites de tentatives. Aucun changement de secret MFA, de droits, de données métier ou de schéma.

## Préparé — Disponibilité des sessions annuaire (#1341)

- Éviter les transactions de projection répétées pour un profil inchangé, après validation de session auprès de l'autorité, et synchroniser les sociétés seulement lorsque leur révision change.
- Conserver une session valide lors d'une panne technique : refus HTTP 503 au lieu d'une fausse expiration HTTP 401. Renouvellement atomique des présences actives ; récupération et transitions toujours verrouillées.
- Correctif serveur sans migration ni modification des habilitations, distinct de la remédiation d'audit complète. Recette et promotion du commit exact décrites dans `docs/runbooks/directory-session-availability-1341.md`.

## Préparé — Mon compte et avatar (#1338 / frontend #1582)

- API personnelle strictement limitée au compte connecté : nom/prénom, email, téléphone et avatar prédéfini ; annuaire partagé et audit conservés. Retour possible d’une image importée à un personnage, sans effacer les médias historiques.
- Aucun champ de droits, contrat, mot de passe ou MFA modifiable dans ce parcours. Aucun changement de schéma ou dépendance ; livraison coordonnée avec le frontend.

## Préparé pour livraison commune — CERP 2.0 (#1577 / #1331)

- Intégration commune avec inscription, paramétrage et annuaire partagé (#1563/#1568). Droits applicatifs minimaux corrigés sur les tables de suivi du démarrage ; les quatre migrations sont appliquées, rejouées et vérifiées sous cerp_app sur un clone de schéma isolé, sans données métier.
- Vérifications de l’ensemble : 99 tests backend ciblés, compilation stricte, inventaire OpenAPI régénéré (1 524 opérations). Déploiement et recette intégrale restent distincts de ces contrôles.
- Version produit 2.0.0, affichage 2.0 dans l’interface web et le bureau Electron. Conservation des identifiants techniques exacts pour le support.
- Livraison via dev puis main, branches Prod créées au commit effectivement livré. Publication et recette restante non revendiquées par cette préparation.

## Préparé pour livraison commune — Autocontrôle papier/tablette (#1328)

- Scan obligatoire de la fiche renseignée, rattaché au contrôle exact de l’OF et de l’opération. Aucune ressaisie des mesures ni libération automatique ; résultat et instruments confirmés, décision qualité séparée. Saisie numérique conservée.
- Mode persistant, commandes versionnées/idempotentes/auditées, protection du scan utilisé et des quantités, accès terminaux appairés strictement limité. Migration additive qualifiée sur schéma PostgreSQL17 isolé ; aucune ancienne archive réécrite.
- Recette intégrale reportée à la demande humaine ; publication commune avec inscription/paramétrage, pas de déploiement indépendant de ce lot.

## 2026-10-14 — Compatibilité GED Finance (#1268)

- Aligner les métadonnées du profil GED historique de Prod avec le contrat canonique de Test, en conservant documents, liens, utilisateurs et protections existantes. Un lien proforma exige son parent réel.
- Vérifier tous les auteurs canoniques du modèle Finance composé, remboursements et corrections compris, sans modifier les checksums des migrations déployées.

## En développement — Historique des remboursements (#1268)

- Lecture typée et protégée de l'historique d'un avoir, avec remboursements originaux et corrections conservés. Treize tests HTTP de permissions/filtre et build strict 1 508 routes passent ; PostgreSQL17 sous droits applicatifs confirme trois faits dont deux corrigés. Raccordement de la fiche avoir dans le lot frontend1571, sans nouvelle migration pour cette lecture. Lot Finance non déployé.

## En développement — Correction des remboursements (#1268)

- Contrepassation complète, montant/société/devise repris de l'original, motif et dates contrôlés, répétition idempotente sans second validateur. Les preuves originales restent immuables ; les soldes économiques retrouvent leurs budgets. L'export inverse les comptes/journal/axes d'origine malgré un nouveau paramétrage, et conserve leur export. Original non exporté et correction peuvent partir ensemble. 8 027 tests et build strict passent ; deux corrections/replays, doublons, remplacement des remboursements et soldes bancaires/client/TVA finaux nuls qualifiés sur PostgreSQL 17 isolé. Écran de correction, contrepassation des encaissements, déploiement et recette réelle restent ouverts.

## En développement — Avoirs d’acompte monétaires (#1268)

- Sélection HT exacte sur une facture386 qualifiée, TVA cumulative d’origine et aucune consommation physique de pièces. Contrat conservé pour les avoirs par quantité ; brouillons et avoirs émis partagent leurs budgets, preuves et rollback protégés. 8006tests et build strict passent ; trois brouillons/replays PostgreSQL17 isolés totalisent100HT/20TVA, double réservation et quantité physique frauduleuse refusées. États fiscaux initiaux simulés ; recette réelle et reste du lot Finance non terminés.

- #1568 : précision finale comptes/entreprise communs et synchronisés, référence Production, aucun profil/société fictifs. Le provisionnement local ne qualifie pas encore cet annuaire ; activation réelle fermée même avec le flag, en attendant l’intégration Auth/MFA/entreprise commune. Précontrôle d’identités en agrégats seulement, sans rapprochement automatique d’IDs locaux.

## 2026-10-14 — Managed Test instances (#1568, local qualification)

- Durable numbered registry, common-Test admin/MFA authorization, idempotent create/retry/delete commands and fail-closed HTTP/WebSocket routing to fixed per-database APIs.
- Root helper with blank canonical template, private instance keys/storage, pinned releases, physical identity checks and verified snapshot/archive before deletion. Local qualification and hosting activation limits are documented in `docs/architecture/managed-tests-1568.md`.

## 2026-10-14 — Test signup and initial setup (#1563)

- Opt-in signup restricted to the actual Test database, server-owned privileges, canonical RH targets/schedules, catalog avatars and mandatory initial MFA.
- Private personal avatar uploads with shared secure media promotion, stable command retries and audit; administrative invitations can atomically provision the catalogue avatar and RH profile while retaining the Inactive lifecycle. Test privilege exception fails closed on the actual connected database.
- Source-backed setup status and first-ten-login reminder, per-user progress, canonical company creation with versioned legal mentions and idempotent commands.
- Additive migration, guarded rollback and local isolated PostgreSQL/API evidence. See `docs/architecture/initial-setup-1563.md`.

## 2026-10-14 — Impression après planning (#1320)

- Demande persistante créée au premier engagement d'une opération, y compris externalisée, sans reprise automatique des anciens créneaux ni doublon lors d'un déplacement. Prise en charge par poste, exemplaire lié atomiquement à son intention et accusé audité ; une acceptation OS reste distincte d'une sortie papier.
- Métadonnées PDF issues de la connexion PostgreSQL et de l'acteur authentifié. Qualification PostgreSQL 17 isolée : triggers transactionnels, concurrence, replays, droits et rollback protégé passent. Émission/préparation initiales synthétiques ; publications et recette native réelle suivies séparément.

## En développement — Dossier de fabrication complet (#1320)

- Premier exemplaire OF officiel sans filigrane, puis DUPLICATA ; brouillons marqués BROUILLON. Demandes idempotentes et compteur persistant distinct des téléchargements, variantes archivées séparément en GED, original conservé. Route et bouton d’impression OF raccordés ; compilation stricte, 121 tests backend, 5 tests du bouton et concurrence PostgreSQL 17 qualifiés avant publication.
- Dossier complet raccordé aux plans GED figés et à l’autocontrôle exact de l’OF, avec suivi MD61 et préparation MD38 conditionnelle. Éditions et variantes archivées séparément ; compteur et impression du dossier atomiques. Bouton guidé sur la fiche OF/export, accès direct aux rubriques manquantes. 106 vérifications backend, 9 vérifications web et commandes concurrentes PostgreSQL 17 qualifiées. L’automaticité après planning, la queue A4 Electron et la recette réelle complète restent en cours.

## En développement — Proformas et sociétés facturées (#1268)

- Avoirs sur factures payées : correction distincte de l'encaissement, calcul du crédit client et remboursements avec origines bancaires choisies côté serveur, preuves immuables, replay et export sans double TVA. Paiements reçus après un avoir d'acompte : TVA restante par catégorie, anciennes écritures conservées. 7 945 tests / 721 fichiers, build et commandes PostgreSQL17 isolées passent. Erreur de droit SELECT FOR UPDATE corrigée sans élargir les permissions ; fixtures et remboursement excessif corrigés après reproduction. Avoirs monétaires arbitraires, contrepassations, interface et recette réelle restent ouverts ; lot non déployé.

- Classification fiscale des acomptes, comptes configurés d’avances/TVA en attente et ventilation TVA immuable par paiement. Export complémentaire sans seconde banque ; reprise figée d’acomptes sur facture finale. 7 920 tests / 716 fichiers, build et commandes PostgreSQL17 isolées passent. Migration additive avec rollback protégé, sans backfill historique. Interface, remboursements/contrepassations et recette réelle restent en cours ; lot non déployé.

- Avoirs partiels : prix/remise/TVA d'origine, budgets et dernier centime repris sans double remise ; quantités et montants déjà crédités contrôlés. Deux ambiguïtés de paramètres SQL à la création corrigées après reproduction PostgreSQL. Empreinte d'aperçu stable après stockage des quantités. Motifs PDF en français et exemple relu. 7 907 tests / 713 fichiers, build et repositories natifs isolés passent ; émission réelle, avoirs déjà payés/remboursements, comptabilité des acomptes et écrans restent ouverts avant déploiement.

- Remise globale et TVA : ventilation documentaire commune figée pour PDF, facture électronique et export comptable. Lectures de brouillon exactes et échéanciers conservés ; prix financiers à quatre décimales, anciens exemplaires/lignes figées inchangés. 7 894 tests / 711 fichiers, build strict et exports comptables réels sur PostgreSQL isolé passent. Comptabilité des acomptes, avoirs partiels, écrans et recette fiscale/métier restent ouverts ; aucun déploiement de ce lot. Référence visuelle commune à tous les exports précisée selon l'OF approuvé.

- Factures finales : affectation des acomptes réellement encaissés, net à payer/échéances cohérents et contrôle des budgets dans PostgreSQL ; aucune seconde entrée de trésorerie. Faits figés repris en PDF et facture électronique. Factures/avoirs au dessin structuré commun, précision des prix conservée, exemples fictifs relus. 7 867 tests et build strict passent ; comptabilité, interface et recette fiscale/métier restent ouverts avant déploiement.

- Document proforma : design commun structuré, destinataire/sociétés séparés, précision des prix et quantités, snapshot et bytes exacts conservés au replay, parent GED Finance et quatre transports documentaires sécurisés. Correction du cycle d’aperçu créé par ses métadonnées de liaison.7 842 tests/705 fichiers, build et émission commerciale PostgreSQL isolée passent ; déduction des acomptes, interface et rangement GED/recette live restent en cours. Aucun déploiement de ce lot.

- Factures finales : destinataire physique distinct de la société facturée autorisée, quotas de quantité par affaire/société sur plusieurs BL et brouillons, contributions append-only. Prix de la proforma figés, aperçus cohérents en lecture seule, aucun double comptage des lots ni réouverture automatique après avoir.7836 tests/704 fichiers, build et qualification PostgreSQL17 isolée passent. Déduction des acomptes, interface et recette fiscale/live restent en cours ; ce lot n’est pas déployé.

- BL : couverture proforma par affaire et société facturée, cohérence des sources physiques, refus des sources modifiées et regroupements incompatibles. Aperçus cohérents, ordre de verrous partagé avec Finance et reprise409 après changement concurrent d'encaissement ; aucune livraison autorisée par un instantané périmé.
- Décision structurée de prépaiement à la commande, sans imposer de décision aux anciennes commandes. PostgreSQL17 isolé : concurrence SERIALIZABLE, attentes réelles de verrous et jointures BL passent. Suite complète7782 assertions/700 fichiers et build passent ; écrans, facture finale et déploiement encore en cours.

- Règles exactes de couverture des affaires, répartition de quantité entre sociétés, paiements partiels/annulés, libérations et avoirs d'acompte. Prix/remises/TVA lus dans la commande ; aucun champ « payé » ne fait autorité.
- Modèle SQL additif et commandes réelles éprouvés sur PostgreSQL 17 isolé : permissions, répartition entre sociétés, reprise des brouillons, annulation sans encaissement, audit/replay et concurrence de double création. Un retrait d'affaire ne dispense pas silencieusement du paiement ; l'historique et le rollback restent protégés. Aucun changement de schéma Test/Prod. Dix opérations API écrites avec Finance/RBAC ;246 tests ciblés et build vert. Écrans, PDF/GED, BL, acomptes, factures finales et budgets financiers encore en cours ; aucun déploiement ni parcours métier complet revendiqué pour ce lot.
- Ventilation/libération de règlements déjà affectés, aperçus/brouillons d'acompte monétaires plafonnés par société et filiation fiscale obligatoire. Distinction386/380 dans les documents PDF/électroniques, sans seconde remise de commande ni consommation de pièces. Douze opérations proforma,330 tests et build verts ; SQL et repositories de ventilation éprouvés avec fixtures fiscales synthétiques sur base isolée. Émission Finance complète, comptabilité, factures finales, BL, écrans et recette live restent en cours.
## 2026-10-14 — Fiche papier d’autocontrôle

- Nouvelle fiche vierge avec grille cotes/tolérances, première et dernière pièce, instrument, surveillance, opération et visa. Logo CRP, titre centré, numéro rouge et zones encadrées selon la référence approuvée. Mesures et signatures jamais préremplies.
- Code client, définition figée et affaires exactes capturés ; fabrication interne identifiée. Date Europe/Paris, pagination répétée et consignes longues conservées ; anciennes fiches stockées inchangées.
- Six cas dédiés, build strict, suite complète et lecture des sources réelles sous cerp_app validés. Saisie tablette, dépôt du scan, fiche jaune et impression du dossier complet restent en cours.

## 2026-10-14 — Calendrier et nombres Finance

- Factures et avoirs utilisent la date Europe/Paris lors de leur émission. Après minuit en France, la date UTC de la veille ne fuit plus dans le numéro et le document. Les exemplaires déjà émis restent immuables.
- Les PDF financiers affichent les quantités et taux sans les zéros de stockage, en conservant chaque décimale significative. Aucun montant ni instantané recalculé.
-136 tests ciblés,7653 tests/688 fichiers et build strict passent ; aperçu compilé inspecté.

## 2026-10-14 — Provenance des lots produits

- Stock et BL affichent les lots matière débités et les lots revenus d'un traitement à partir des preuves de fabrication enregistrées. Projection commune à douze lectures, références historiques conservées, débits compensés exclus et traitement distingué d'une sous-traitance quelconque.
- 7 651 tests / 688 fichiers, build strict et lecture réelle READ ONLY de LOT1310 passent. Aucune ressaisie de traçabilité ni nouvelle écriture de stock ; les validations qualité et d'expédition restent actives.

## 2026-10-14 — Stock déjà réservé à la commande

- L'aperçu de relance reconnaît la couverture physique propre des lignes.12 déjà réservées et8 libres ne produisent plus une fausse proposition de fabrication de4 pièces. Aucune réservation supplémentaire ni planning fictif ; provenance OLD/NEW et contrôles physiques conservés.
- Lecteur réel vérifié en lecture seule sur Base Test, suite complète7641 tests/687 fichiers et build strict passent. Les commandes de reprise, qualité et expédition gardent leurs garde-fous et leur audit.

## 2026-10-13 — Reprise stock et annulation explicite de brouillon (#1305)

- La reprise stock seul vérifie tous les OF actifs, y compris hors génération. Aucun planning ou démarrage n'est simulé.
- Une annulation avant fabrication refuse les pointages, débits, réservations physiques, créneaux, regroupements et sous-OF actifs à traiter. Les affectations d'achat non engagées sont annulées avec audit et notification fournisseur ; achat, réception, prix, quantités, lots et documents restent inchangés. Un brouillon incomplet peut être annulé sous ces contrôles.

## 2026-10-13 — OF atelier au-dessus du pli A4 (#1300)

- Cartouches essentiels resserrés, délai et quantités accentués ; libellés Dimensions mini et Débit par brut. Repère de pli imprimé en pointillés gris fins, détails en dessous. Nomenclature et gamme complètes avec leur typographie inchangée.
- Gabarit 1.7, réimpressions 1.4/1.5/1.6 conservées à l'identique. Vérification géométrique du pli à 148,5 mm sur le boîtier complet et les OF de recette ; aucun changement de données métier.

## 2026-10-13 — OF atelier compact et échéance interne (#1297)

- Bandeaux de zones moins hauts, retrait des deux informations redondantes du cartouche matière/pièce, tableaux de synthèse courts conservés sur une page.
- Échéance AR ou cible interne originale visible dans l'en-tête ; les anciens PDF1.4/1.5 conservent leurs rendus.113 tests ciblés, compilation stricte et toutes les pages des trois exemples vérifiées. Aucune migration ; recette globale toujours en cours.

## 2026-10-13 — Stocks de versions mineures interchangeables (#1294)

- Autoriser les deux sens d’une chaîne approuvée de révisions mineures sans impact d’interchangeabilité, à PT/indice identiques. Les limites majeures et les versions non approuvées restent exclues ; le lot conserve sa version réelle et tous les contrôles qualité/réservation.
- Migration de vue avec supports de préflight/vérification/reprise ; 20 assertions PostgreSQL sur la requête réelle et reproduction en lecture seule du lot de recette. Validation métier et déploiement suivis séparément.

## 2026-10-13 — OF atelier : nomenclature et sources (#1285)

- Nomenclature avant gamme, titre et numéro centrés, durées en minutes/heures-minutes. Lecture cohérente des sources figées, sorties matière, compteurs nets, BL réellement expédiés et parts des regroupements. Réimpression et essais idempotents retournent l’édition enregistrée. La fiche de gamme affiche uniquement le code client.
- 103 tests ciblés, 13 cas SQL PostgreSQL en lecture seule et producteur réel des PDF Test OF95/101. Build strict/contrat 1 479 opérations. Aucune migration ; recette globale et visuels automatiques du chantier parent restent ouverts.

## 2026-10-13 — PDF OF lisible en atelier (#1282)

- Nouveau gabarit OF1.3 : zones opaques, opérations regroupant temps et visas, références répétées et durée par pièce précise.
- Socle éditorial versionné et panneaux PNG/JPEG complets ; conservation des rendus classiques et des archives existantes.
- La migration des autres exports et le gel des logos/plans/outils restent dans le chantier PDF.

## 2026-10-13 — Reprise qualité après annulation (#1279)

- Exclure un contrôle annulé avant la sélection de la dernière décision qualité, sans cumuler les autorisations ni retirer les garde-fous.

## 2026-10-13 — Annulation d’un contrôle vide (#1276)

- Annuler avec motif et audit un contrôle ouvert sans mesure ni décision ; conserver sa source, sa population et son plan figé.
- Reprendre avec le plan applicable corrigé, sans libérer ni modifier le stock lors de l’annulation.
- Protéger la concurrence et les preuves annulées dans PostgreSQL ; qualifier le parcours jusqu’à la libération normale du lot.


## 2026-10-13 — PDF du bon fournisseur approuvé (#1270)

- Archiver le PDF approuvé dans la même transaction que le gel commercial, avec reprises sans doublon et historique du brouillon conservé.
- Réémettre depuis les données et CGA figées ; dater explicitement les régularisations anciennes et expliquer les compléments de prix.
- Qualifier PostgreSQL, coffre GED, annulation transactionnelle et rendu PDF sur une copie isolée de Base Test.


## 2026-10-13 — Clôture canonique d’un traitement complet (#1273)

- Terminer la phase externe quand tous ses dossiers sont clos et que toute la population est retournée, libérée et transférée, avec preuve immuable par origine.
- Fournir les quantités de l’opération au planning et à la disponibilité sans inventer de pointage interne, de stock ou d’OF de récupération.
- Conserver les contrôles qualité actuels, refus de double comptage et revue explicite des anciens pointages ; réparation des dossiers déjà clos par le même service, avec simulation transactionnelle par défaut.

## 2026-10-13 — Dossiers de traitement par origine (#1269)

- Autoriser plusieurs dossiers pour une même opération, avec un dossier immuable par ligne fournisseur et origine matière ; conserver les registres existants.
- Rejouer la création sur une même ligne sans doublon ni erreur serveur ; refuser les paramètres incompatibles et les quantités annulées.
- Contrôler les pièces expédiées cumulées sur l'opération, tout en conservant les limites par dossier, la qualité, les origines et les habilitations.

## 2026-10-13 — Minimum fournisseur et origines matière (#1265)

- Contrôler le minimum sur la quantité de la référence dans la commande, sans regrouper les lignes de traçabilité par lot ni changer leur tarification.
- Recontrôler après modification/annulation et avant soumission, approbation ou envoi ; isoler commande, article, catalogue et unité.
- Recette PostgreSQL sur une copie isolée : origines 18+2 et 2+18, concurrence, replay, modification et refus du total insuffisant.

## 2026-10-13 — Échéances calendrier du poste opérateur (#1262)

- Projeter explicitement les dates PostgreSQL en ISO et conserver le jour/année du pilote DATE, sans conversion UTC ou chaîne locale incomplète.
- Éviter l’affichage erroné en 2001 dans Atelier/Découpe ; conserver intégralement les échéances métier et le tri.

## 2026-10-13 — Complément d’une réservation matière (#1259)

- Compléter atomiquement la réservation du même besoin/lot et son affectation sur la barre existante, avec identité, consommations et historique conservés.
- Affecter le besoin dès la création ; conserver les contraintes d’unicité, contrôles de stock/qualité, expiration et rejouabilité.
- Reproduction sur une copie isolée de Base Test avec les repositories et les contraintes PostgreSQL réels.

## 2026-10-13 — Identité et transferts des barres (#1256)

- Migration additive conservant le numéro scanné immuable et les transferts physiques prouvés après identification.
- Validation de la succession complète des migrations et des transferts, avec les contrôles de stock au commit.

## 2026-10-12 — Décisions qualité et barres (#1246)

- Source physique et contexte réception pour les décisions guidées.
- Réessai idempotent ; un rebut partiel conserve le verdict du reliquat du lot.


## 2026-10-12 — Comptage matière guidé (#1246)

- Les lignes d’inventaire indiquent leur unité et l’obligation de compter les barres, sans divulguer les longueurs théoriques en mode aveugle.


## 2026-10-12 — Annulation revue avant prélèvement (#1033, en préparation)

- Présenter les engagements avant annulation et permettre au planificateur de conserver la fabrication pour le stock libre.
- Garder les réservations donneuses, décisions antérieures et historiques ; réconcilier les conflits et reprises réseau.
- Lot Urgences toujours non déployé ; retour après prélèvement à terminer.


## 2026-10-12 — Reprise après ajout de récupération (#1034, en préparation)

- Prévoir explicitement le réglage et la reprise des phases clôturées hors découpe, en conservant leur historique.
- Conserver le refus définitif après découpe et les engagements clients.
- PR Urgences en cours, non déployée.


## 2026-10-12 — Compléments de récupération (#1034, en préparation)

- Enregistrer les compléments fournisseur et créneaux du regroupement dans la même transaction ; corriger le comptage par prestation.
- Branche Urgences non déployée ; recette globale et annulation en cours.


## 2026-10-12 — Prévisions fournisseur (#1034, en préparation)

- Prévoir le retour des prestations avec les préparations fournisseur enregistrées, sans inventer d’envoi ni contourner la qualité.
- Lot Urgences encore en brouillon ; ajout externe transactionnel et recette globale à terminer.


## 2026-10-12 — Application transactionnelle des récupérations regroupées (#1034, en préparation)

- Ajouter la découverte des producteurs compatibles et la confirmation atomique : allocation, quantité, matière, composants, créneaux et dossier actualisé.
- Préserver les temps et quantités déjà pointés, protéger les affaires donneuses et retrouver le producteur lors de l’approbation.
- Refuser les propositions périmées ; conserver le rejeu exact et les preuves immuables. Aucun prélèvement autorisé par cet ajout seul.
- Lot toujours en brouillon : prestations externes, phases clôturées, réconciliation après engagement et recette S06 restent à terminer avant déploiement.


## 2026-10-12 — Réservations matière des ajouts de récupération (#1034, en préparation)

- Ajouter un transfert transactionnel interne vers un regroupement ayant déjà consommé de la matière : conserver les consommations, les quantités préparées, les lots et les compteurs de stock.
- Conserver le journal initial du regroupement et enregistrer les compléments dans un journal immuable. Restituer les quantités exactes lors d'une dissolution encore autorisée, sans doubler les nouveaux lots.
- Recontrôler les exigences, la qualité et les origines après verrouillage ; refuser un transfert sans allocation exacte de récupération dans la même transaction.
- Fonction interne seulement : le raccordement à la validation du planning reste à terminer. Aucun nouveau bouton, activation ou déploiement.

## 2026-10-12 — Aperçu d’ajout avant fin de découpe (#1034, en préparation)

- Calculer la charge supplémentaire d’un OF de récupération sur un regroupement compatible, sans modifier les quantités pointées, les réservations ni les créneaux.
- Contrôler les matières et sous-pièces physiques, les origines matière, les calendriers et capacités partagées, l’AR initial et les délais courants de chaque affaire.
- Refuser une découpe clôturée, une autre PT, un autre client ou une fin trop tardive ; proposer de garder l’OF séparé. Lecture réservée au planificateur, sans cache ni action d’application à ce stade.
- Lot toujours en brouillon : aucun déploiement ni validation de recette complète.

## 2026-10-12 — Récupérations dans les producteurs regroupés (#1033/#1034, en préparation)

- Maintenir le blocage de démarrage des récupérations en attente ou annulées à travers les regroupements actifs et leurs sous-pièces.
- Protéger le planning des autres clients après le prélèvement également ; retrouver le client des OF sources et protéger les enfants d'un producteur partagé.
- Contrôler les chemins multiples, les groupes dissous et les cycles de généalogie avec le SQL réel sous le rôle applicatif, sans modification des données métier. Aucun changement de schéma ni activation du parcours d'ajout avant découpe.

## 2026-10-12 — Réceptions des récupérations urgentes (#1033, en préparation)

- Réserver les pièces conformes à l’affaire donneuse d’origine, dans la limite du prélèvement urgent ; conserver le surplus libre.
- Conserver une preuve immuable par réception, lot et réservation, y compris après libération qualité partielle et depuis un OF regroupé.
- Exposer les quantités réaffectées et restantes ; protéger contre les doubles attributions, les changements d’identité de l’OF et le dépassement de sa part de production.
- Migration additive avec verify et rollback protégé. Lot #1033/#1034 toujours en brouillon, sans déploiement.

- #1209 — Sous-traitance : clôture après réception complète, sans autoriser de nouveaux mouvements.


## 2026-10-12 — Couleurs clients et maintenance annuelle (#1169 / #888)

- Palette client commune sans rouge ; rouge réservé aux problèmes.
- Une heure le jeudi, toutes les machines actives proposées ; un jour annuel par défaut, règles existantes préservées.


- #1209 — Sous-traitance : clôture après réception complète, sans autoriser de nouveaux mouvements.

## 2026-10-11 — Client dans le snapshot de planning (#1206)

- La lecture centrale joint la fiche client existante et expose le nom et la couleur en complément du code. Ces métadonnées participent à la version de l’opération. Aucun changement de droits, de calcul, de ressource ou de schéma.

## 2026-10-11 — Canonical routing type in planning (#1203 / WP-287)

- Expose the frozen operation type alongside the existing canonical phase. Machine planning distinguishes machining operations without parsing free-text designations.
- Include the qualification-derived type in internal task versions. Resource eligibility, calendars, permissions and atomic simulation/apply guards remain authoritative. No database migration.

## 2026-10-11 — Subcontract documentary evidence ownership (#1200)

- Keep the work package's immutable evidence reference without adding an unsupported GED parent to the source document. Creating a package from a sent supplier order now preserves the plan's canonical ownership and private read policy.
- Retain canonical line/operation/evidence prerequisites and atomic audit/outbox rollback. Reproduce the deployed registry rejection and cover successful creation and prerequisite refusal. No migration or historical-data change.

## 2026-10-11 — Exact central planning timestamps (#1197)

- Preserve PostgreSQL Date milliseconds when mapping occupied, forecast and actual intervals. Adjacent cuts now start at the full persisted end instead of overlapping its final fraction of a second and failing the database exclusion constraint.
- Keep existing slots, capacity rules and transaction protections unchanged. No migration or historical rewrite. Reproduce the observed 600 ms overlap with mapped PostgreSQL dates and verify exact adjacency.

## 2026-10-11 — Ready upstream planning and pending future steps (#1194)

- Allow ready cutting/turning commitments while an unrequested, uncommitted and never-started downstream step awaits preparation. Keep its warning visible and leave it undated; no external availability or OF completion is invented.
- Explicit requests, existing commitments, locks, real production and supplier departures remain blocking. Preserve canonical recomputation, qualification, capacity, dependency-cycle and client-urgency guards. No migration or historical-data change.
- Add the canonical operation phase to the central task DTO for guided backlog ordering; no label parsing.

## 2026-10-11 — Receipt context version timestamp (#1191)

- Return the OF receipt context version as ISO 8601 UTC with PostgreSQL microsecond precision, so its unchanged optimistic-version token satisfies the strict receipt validator. Fix the observed HTTP400 before lot or stock creation.
- Preserve version comparisons, authorization, idempotence, quality and lane routing. Verify the actual context SELECT and validator under multiple database time zones; no migration or historical-data rewrite.

## 2026-10-11 — OF quality pending execution SQL (#1188)

- Compare the source identifier as text when the same SQL parameter also denotes the operation UUID. Fix the observed PostgreSQL42883/HTTP500 when opening an operation control and the same lookup during creation.
- Reproduce the original error and execute both corrected SELECTs with PostgreSQL-inferred parameter types in a READ ONLY transaction as cerp_app. No migration or historical-data change.

## 2026-10-11 — Frozen OF operation quality context (#1185)

- Prepare session quality controls from the owning OF, active operation, physical population and frozen plan; use the READY self-inspection provenance for a plan attached after the initial dossier freeze.
- Preserve the operation link in canonical executions, reject conflicting scope and concurrent duplicate pending controls, and keep newer published revisions from silently replacing the captured plan. Existing measurements and snapshots remain immutable; no database migration or permission change.

## 2026-10-11 — Cutting station execution provenance (#1182)

- Start cutting time with the existing ADAPTER provenance accepted by the canonical pointage constraint, fixing the observed HTTP500/23514 at the first station start. No schema or historical-data change.
- Preserve identified-operator audit, transaction authorization, idempotence, material/readiness guards and machine-independent cutting. Add an adapter/SQL source-contract regression that fails on the original value.

## 2026-10-11 — Single authorized metrology validator (#1179)

- Apply the requested ordinary workflow: an authorized user may record measurements and validate that execution's verdict. Keep verdict-validation permissions, measurement/certificate requirements, fresh previews, frozen records and actor audit.
- Preserve explicit stricter policies, exceptional due-date approval and return-from-quarantine rules. No authentication/MFA change, migration or historical validation rewrite.
- Cover same-author verification/calibration/intervention, a different validator and explicit separation alongside existing metrology guards.

## 2026-10-11 — Exact supplier PDF unit prices (#1176)

- Preserve sub-cent prices such as 0.025 EUR/mm and show exact quantities without database decimal padding in newly rendered official supplier purchase orders.
- Keep monetary totals rounded to cents, immutable snapshots and previously archived PDF bytes unchanged; no schema migration or business-data rewrite.
- Add precise-decimal, invalid-value and real-PDF rendering regressions, including the 3000 mm / 75 EUR HT / 90 EUR TTC recipe case.


## 2026-10-11 — Availability of incomplete quality executions (#1173)

- Detail and verdict preview report zero releasable quantity while mandatory checks are incomplete, including old positive ledgers. New measurement recalculations no longer mark partially checked units as conforming.
- Preserve completed conforming/partial controls, approved sampling, existing measurement history and the authenticated incomplete-verdict release gate. No migration or stock movement.
- Add recipe-based domain regression cases for missing dimensions, completed and partial controls, pending values and historical ledgers.

## 2026-10-11 — Assembly quantities on manufacturing documents (#1170)

- Other active-order coverage counts the same technical piece/version, customer and assembly/BOM branch. Assembly components no longer count as deliverable finished assemblies; child demand does not inherit finished-assembly stock allocations.
- A justified frozen assembly exemption prints material as non-applicable instead of warning about an impossible missing cut length. Unverified, machining and material-consuming definitions retain the warning.
- Add isolated PostgreSQL coverage and document regression checks. Preserve archived documents, internal integrity checks, API authorization and business records. No schema migration.

## 2026-10-11 — Présentation simplifiée des documents (#1167)

- Retire les empreintes des futurs PDF métier et des motifs GED générés. Conserve les empreintes stockées, les contrôles d'intégrité, l'audit et les alertes de provenance manquante ; aucune réécriture des archives ni migration.

## 2026-10-11 — Applicable assembly BOM scope (#1161)

- Generation, frozen-source preparation, child reconciliation, commercial component preview and technical sheets share one applicable BOM scope. Preserve legacy-only occurrences; exclude other indices once a piece has version-scoped definitions. Keep frozen/engaged orders and stock guards intact. No migration or historical rewrite.
- Add isolated PostgreSQL regression coverage for the observed cancellation of both assembly sub-orders, repeated synchronization, revision selection, distinct occurrences and refusal guards. Actual recipe replay remains pending.

## 2026-10-11 — Exact assembly enum regression (#1162)

- Keep the exact operation enum assertion aligned with the canonical ASSEMBLAGE type delivered by #1146; explicitly verify its accepted payload. No runtime, timeout, retry or skip changes.

## Current draft preparation policy — #1158 — 2026-10-11

- Generate root/child/incomplete/deferred orders and batch metadata with the shared policy version. Re-evaluate only unfrozen drafts under current mandatory rubrics; retain frozen and historical policy, normal review/audit and execution gates. No migration or historical data rewrite.
- Add regression coverage for policy lifecycle, generated quantities, deferred children and durable replay/conflict. Actual Test replay and the full ERP recipe remain pending.


## 2026-10-11 — Canonical plan handoff (#1155)

- Document dossiers recognise the same published, scan-released revision plans as OF preparation. Archives retain their type/revision metadata and remain preserved.

## 2026-10-11 — Assembly purchased requirements (#1152)

- Assembly supply analysis uses purchases from each selected technical version. Historical unversioned purchases remain a fallback, without counting obsolete revisions or merging distinct requirements.

## 2026-10-11 — Définition de fabrication des assemblages (#1149)

- Le premier indice reprend le type de pièce choisi. Un indice brouillon peut corriger son mode de fabrication depuis la fiche, avec contrôle de concurrence et audit ; les versions publiées restent figées. La recette complète reste en cours.

## 2026-10-11 — Montage canonique (#1146)

- Le type Assemblage est reconnu dans la gamme et le parcours OF. Le montage sans machine CN utilise uniquement son poste autonome actif, explicitement affecté. Les contrôles composants/qualité et dossiers figés sont conservés ; recette complète encore en cours.

- NC liée à un contrôle : héritage des liens lot/réception/fournisseur connus avant verrou qualité, refus des contradictions (#1143).

## OBS080 — #1140 (2026-10-11)

- Filtre UUID du BL dans le comptage et les sources paginées de facturation ; intersection des filtres et éligibilité existantes conservées. Aucune migration.

## 2026-10-11 — Qualité : protéger les contrôles à plan figé (#1137)

- Les routes historiques refusent les contrôles liés à un plan avant toute écriture et conservent les vrais contrôles historiques.
- Verrou transactionnel partagé avec le poste Qualité ; aucune migration ni modification des permissions.

## 2026-10-11 — reprise de réservation et statut commande (#1123)

- Lire le statut réel depuis le dernier événement de commande_historique, ordonné par date puis identifiant. La table commande_client ne contient aucun statut de workflow : sa lecture provoquait une erreur500.
- Retirer la colonne inventée des fixtures PostgreSQL et vérifier le refus des commandes annulées, les événements hors ordre et une annulation entre contrôle et réservation. Aucun changement de schéma ou de données métier.

## Delivery quantity projections — #1132 — 2026-10-10

- Read reserved quantity as the unconsumed remainder, including any current preparation. Preserve historical reservation totals and all stock writers.
- Project a draft/ready BL's remainder from requested minus actually delivered minus the whole preparation for that order-affair allocation on this BL, including multiple lots/lines. Shipped and cancelled BLs report the current real remainder; an unbound demand stays unknown.
- Cover the canonical SQL projections under isolated PostgreSQL. No migration or business-data repair. Actual Base Test replay, light/dark visual acceptance and the whole ERP recipe remain pending.

## 2026-10-10 — annulation après expédition partielle (#1129)

- Libérer uniquement le restant non consommé, conserver les traces déjà expédiées et vider la préparation annulée dans la même transaction.
- Refuser une réservation partagée avec un autre BL ouvert et actualiser les quantités de l’affaire depuis les engagements actifs.
- Régression PostgreSQL réelle : réserver3, expédier1, annuler2, puis reprendre le restant sur la même affaire. Rejeu Base Test encore requis.

## Delivery stock recovery — #1123 — 2026-10-10

- Preview the existing affair remainder and reserve eligible free physical stock through the canonical transaction. Retain cancelled BLs, released reservations, OLD documents and initial AR promises; create no duplicate affair, OF, shipment or email.
- Require a fresh stock/quality/version preview and a durable idempotency key. Bound shared batch, location and lot entitlement; reject stale, cross-client, blocked or committed-lane stock. Audit and module notifications commit with the reservation. Actual Test UI replay and the overall industrial recipe remain pending.

## Reservation-cart shipment promises — 2026-10-10

- Allow verified partial reservation-cart preparation and retain the consumed/restant quantities. Keep legacy preparation and shipment exact by default. Backend #1110 / OBS061.

- Capture immutable delivery promise quantities/dates in the reservation-cart shipment transaction, alongside stock and receipt/outbox writes. Preserve shipment retry idempotency and proof-based OTD. Backend #1109 / OBS060.
- Append documented reconciliation for proven historical unchanged promises only; revised, partial or unsupported evidence remains flagged for explicit review. Original AR and stock/movement records are retained.


## Independent fixed-lot replenishment roots — #1032 — 2026-10-10

- Create one canonical draft OF per fixed contract lot, with distinct stable identities, original targets and all root links in the workspace. Validate the full selection before generation and return every root on durable replay.
- Add an immutable per-lot identity and deferred completeness guard; preserve legacy acknowledgements and forbid partial or mixed launches. PostgreSQL and common business acceptance remain under validation.

## Contract replenishment preparation — 2026-10-10

- Save immutable fixed-lot proposal snapshots, original targets and applicable technical identities. Recompute the shared coverage in the caller transaction, require freshness proofs and preserve idempotent replies, audit and outbox. No OF, stock, reservation or purchase is created.
- Add guarded PostgreSQL preparation evidence, one current plan per contract and unused-only rollback. WP-286 / #1032 generation and full business recipe remain in progress.

## Invoice reference catalogue — 2026-10-10

- Return qualified billing-frame code/category/French-label records expected by the published invoice workflow, preserving the canonical catalogue and Finance read permissions. Backend #1105 / OBS059. No migration or legal/provider configuration.


## Delivery document routes and subcontract audit — 2026-10-10

- Validate BL and document UUID parameters together so archived pack PDFs and linked documents can be viewed and downloaded. Preserve document linkage, bounded storage, authentication and deletion conflicts. Backend #1102 / OBS058.
- Use the canonical transactional ACTION audit writer for subcontract custody actions and RELEASE/RETURN, preserving actor, quality gates, transaction and outbox delivery. Backend #1099 / OBS057. No migration.


## Historical stock and packaging audit — 2026-10-10

- Use the shared transactional ACTION audit writer when adding an OLD document reference or creating finished packaging. Preserve idempotency, quality checks and rollback; retain durable audit delivery. Backend #1098 / WP-285 / OBS056. No migration.


## Quality delivery policy audit events — 2026-10-10

- Persist activation as ACTIVATED and return to draft as UPDATED, matching the existing audit constraint. Preserve signed policy contents, release gates and transactional rollback. Backend #1095 / WP-285 / OBS054. No migration.


## Delivery calendar dates — 2026-10-10

- Return delivery-line due dates as calendar text from PostgreSQL in detail, line edit and both preparation paths. A 16 October promise stays 16 October in every timezone, without rewriting stock, orders, promises or existing official documents. WP-285 / OBS051. No migration.


## Recipe email routing — 2026-10-10

- Base Test redirects all outgoing mail exclusively to the recipe owner’s authorized mailbox; other internal and external recipients are excluded. Production routing and the isolated E2E sink retain their existing behavior. OBS050 / WP-285. No schema or authentication change.



## Stock valuation verifier successor — #1087 — 2026-10-10

- Verify the exact six-column #1007 key before #1022 and its seven-column successor afterward, retaining valid `NULLS NOT DISTINCT` uniqueness and the validated invoice correction identity.
- Add seven transactional negative cases to the disposable migration rehearsal. No migration, application runtime, route or permission change. Native publication remains pending complete qualification.
- Test the documented legacy shape with retained archives, prove that the old supplier rollback refuses current financial dependencies, and run the original SOL-06 rollback on its restored source prefix. Preserve immutable-patch validation, current-schema integrity, backup fingerprint checks and failure evidence.

## Customer-facing acknowledgement notes — 2026-10-10

- New AR editions exclude the form’s internal operational markers and priority, while preserving public notes and customer requirements. The snapshot and its exact PDF use one public projection.
- Previously archived editions and raw source fingerprints remain unchanged. OBS048 / WP-285 / #1084. No schema or email-delivery change. Runtime and full business recipe remain pending.

## Customer order v2 fully reserved from stock — 2026-10-10

- Prepare the AR without a fictitious planning gate when the launch reserves the complete order from OLD/NEW and generates no OF. Production, technical preparation and contract supply keep their existing gates.
- Explicit replay repairs only an invalid v2 planning state with exact existing allocation and reservation coverage, no OF/BL/sent AR/pending contract supply. Reservations and delivery affairs are reused unchanged; history and audit remain transactional.
- OBS-046 / WP-285 / #1081. No migration. Full industrial recipe remains in progress.

## Persist OF planning notifications — 2026-10-10

- Persist planning submissions, time variance proposals and AR follow-ups with their realtime outbox in the owning OF transaction. Configured active recipients can open the OF directly. Distinct decisions have distinct dedupe keys; a replay emits no second event.
- OBS-043 / WP-285 / #1032. No migration. Full industrial recipe remains in progress.

## Contract fixed-lot projection — 2026-10-10

- Calculate fixed replenishment lots from authoritative monthly shortages, with exact decimals and surplus carried once into later months. Expose a read-only projection without treating it as stock or creating OFs. Seven targeted regressions; no migration.
- Project Office WP-286 / #1032. Persistence, canonical OF generation and common business acceptance remain in progress.

## Metrology measurement persistence — 2026-10-10

- Persist the computed verdict and deviation with each reading or motivated correction, without a second unversioned update rejected by the canonical history trigger. Preserve the trigger, audit, idempotency and validated execution immutability.
- Regression reproduces initial and corrected reading failures. 120 targeted tests pass. No migration; WP-285 full recipe remains in progress.

## Supplier recommendation context — 2026-10-10

- Return the validated numeric OF identity in supplier recommendation evidence when PostgreSQL bigint identifiers arrive as strings. Preserve permissions, ranking and coherent read scope.
- Regression reproduces the browser contract failure with default bigint driver values. No migration. WP-285 full recipe remains in progress.

## Preserve purchases in technical revisions — 2026-10-10

- Preserve purchase dimensions, cutting coefficient, supplier details, price basis, VAT and totals when copying a technical version. Source rows and frozen dossiers remain unchanged.
- PostgreSQL 17 regression fixture verifies values, nulls, zero prices and source scope. WP-285 full business recipe remains in progress.

## Recipe conditional trigger precision — 2026-10-10

- Preserve the conditional OF dossier invalidation trigger while widening numeric precision. Restore its definition, enabled mode and comment inside the same transaction.
- Isolated PostgreSQL application/replay and history/permission checks passed. WP-285 business acceptance remains in progress.

## Recipe decimal precision — 2026-10-10

- Retain fractional technical unit prices and method/OF times with six decimal places. Preserve historical values and the active-execution view permissions; monetary totals remain in cents.
- Isolated PostgreSQL application/replay and history/permission checks passed. WP-285 business acceptance remains in progress.

## Complete backend acceptance fixtures — 2026-10-10

- Register seven CUMP suites in Vitest; refresh contract, lane and scope fixtures without weakening runtime guards (#1059).
- Baseline failures reproduced; affected replay passed (15 files / 149 assertions). Full frozen run required before merge.

## Contract recipe corrections — 2026-10-10

- Create manufactured client articles as sellable, lot-tracked units. Preserve existing links and historical articles; no schema migration.
- Targeted tests passed; full business acceptance remains in progress (WP-285).

## Cumulative client demand coverage — 2026-10-09

- Project remaining firm/forecast demand against shared quality-released stock and committed on-time producers.
- Preserve dedicated stock/producer shares, consume each source once, retain monthly targets and expose a read-only CERP panel.
- Common métier/UI acceptance prepared NOT RUN; fixed-batch OF proposals/generation and historical CADRE release mapping follow separately.

## Explicit forecast conversion — 2026-10-09

- Convert monthly estimates into the canonical firm order aggregate with explicit retained allocations.
- Preserve estimate/firm quantities, versions and immutable links; enforce exact replay, guards and atomic outbox.
- Common métier/UI acceptance prepared NOT RUN; cumulative coverage and fixed-batch OF proposals follow separately.

## Monthly customer estimates — 2026-10-09

- Record monthly customer estimates on contract article families with quantity, due date and customer estimate date.
- Preserve historical article/unit/month identities and audited revisions; enforce versions and exact actor/key replay with atomic outbox.
- Common métier/UI acceptance prepared NOT RUN; firm conversion, cumulative coverage and fixed-batch OF proposals follow separately.

## Historical CADRE association — 2026-10-09

- Explicitly associate historical CADRE with same-client contracts using actual family/unit identities and immutable source snapshots.
- Preserve ordered indices, AR/OLD/stock evidence; enforce canonical composition and BL scope, audit and exact request replay.
- Common métier/UI acceptance prepared NOT RUN; dedicated proforma payment isolation remains pending.

## Delivery affair backlog — 2026-10-09

- Show article affairs before stock reservation; retain client/PO/technical identity and initial sent-AR evidence.
- Separate reserved/prepared/shipped counters and partial/complete states; scope the canonical BL cart to the selected affairs.
- Common métier/UI acceptance prepared NOT RUN; proforma and historical reprise remain pending.

## BL contract compatibility — 2026-10-09

- Resolve canonical contract identities across all BL source orders; reject ambiguous mixtures before commit or stock consumption.
- Guide selections with opt-in contract metadata while preserving legacy strict cart responses.
- Common métier/UI acceptance prepared NOT RUN; proforma/payment isolation and affair backlog remain pending #1030 work.

## Client contract calls — 2026-10-09

- Bind firm calls to client master contracts through the canonical order aggregate.
- Preserve initial article/index, quantity/date and actual canonical line identity, with atomic replay, audit and outbox.
- Use CERP source fields, historical call tables, scoped retries and proactive identity/retention guards.
- Combined business/UI acceptance prepared NOT RUN; explicit legacy CADRE migration remains pending.

## Client contract catalog — 2026-10-09

- Add client-owned contracts, validated article-family selection and explicit replenishment batches.
- Keep recorded technical definitions immutable; resolve future proposals without changing historical orders.
- Enforce role, active client, optimistic version and actor-scoped idempotency with atomic audit/realtime.
- Combined business/UI acceptance prepared NOT RUN; firm-order calls remain pending.

## Reservation-backed lane routing — 2026-10-09

- Configure one explicit physical receipt destination per lane; activate only when all three are valid.
- Route new released output using canonical transfers; preserve receipt, lot and reservation evidence without consuming prepared BLs.
- Serialize topology and Quality/receipt mutations before stock access; retain historical positions unchanged.
- Combined business/UI acceptance prepared NOT RUN by user instruction.

## Released production attribution — 2026-10-09

- Reserve actual affair remainders in current AR order without counting prepared BLs twice.
- Attribute new simple, component, assembly, internal-contract and grouped receipts after real Quality release, with immutable deltas and no duplicate stock entry.
- Restore the receipt response fields required by the existing UI; reject stock quantities exceeding numeric(18,3).
- Physical lane transfers are still inactive. Combined business/UI acceptance remains prepared NOT RUN.

## Physical stock lane foundation — 2026-10-09

- Add versioned physical lane roles and immutable configuration evidence without moving stock or creating another balance.
- Expose canonical per-lot positions, reservation purposes and explicit physical-only availability scope.
- Preserve historical zones, OLD/NEW, quality and occupied reservations; automatic routing remains inactive pending #1029.
- Compile/OpenAPI checks pass; combined business acceptance is prepared NOT RUN.

## Sourced supplier recommendations — #1025

- Add exact OF/version/comparison context, displayed-evidence SHA, current order/catalogue/review references and existing ranking contributions.
- Preserve ranking and price permissions; separate confidence, qualify first and never engage an order automatically.
- Bound coherent PG17 read-only transaction to nine seconds, SQL to two seconds and quality evidence volume; Cache-Control no-store.
- Four fixtures and twelve common acceptance scenarios prepared NOT RUN; local generative service remains to be confirmed.

## Explicit sourced material invoice confirmation — #1022

- Protected Finance/financial Stock intent, full source SHA and actor-scoped UUID replay; no amount input.
- Exact signed Stock/consumed allocation, quantity-neutral balance, proved physical OF attribution and visible unassigned consumption.
- Immutable ledger/guards/audit committed atomically; additive zero-stock candidate, original guard bodies and historic costs preserved.
- Only future explicit margin versions include proved corrections; subsequent return remains unresolved pending policy.
- CUMP PREPARED, no actual financial posting; five fixtures and fifteen common acceptance scenarios prepared NOT RUN.

## Sourced material invoice reconciliation preview — #1019

- Protected Finance read-only receipt/lot proposal, approved invoice and immutable booked acquisition evidence.
- Exact variance split between traced remaining Stock and consumed material, original reliability preserved.
- Shared/old/mixed/partial/credit sources stay explained UNKNOWN; bounded repeatable-read snapshot and full source SHA.
- No financial posting, activation, schema or historical cost change; seven fixtures and combined acceptance prepared NOT RUN.

## Material order transport evidence — #1016

- Freeze complete active purchase-line monetary facts on future receipts; preserve historical proofs and previous capture function.
- Allocate transport by net HT including discount/line flat fees, exact cumulative residuals and capped partial/overreceipt amounts.
- Cursor hash includes the complete monetary basis; changed/removed transport, incomplete evidence and history gaps remain explained UNKNOWN.
- Add reversible capture migration; physical stock unchanged and CUMP PREPARED. Five fixtures and common acceptance prepared NOT RUN.

## Documented invoice header allocations — #1013

- Finance read-only exact-cent proposal for HT amounts outside fiscal lines; no caller amount input.
- Explicit source-checked approval freezes complete invoice/match/archive proof; no historical backfill.
- Subcontract margin source uses documented line allocations; serialized approval intentions and fresh archive checks.
- No physical stock, old margin, schema or CUMP activation change. Combined fixtures/acceptance prepared NOT RUN.

## Supplier receipt fee completeness — #1010

- Cap declared subcontract receipt flat fees by cumulative rounded allocation; exact six-decimal residual across partial/overreceipts.
- Unallocated transport and invalid/unsupported price facts remain explained UNKNOWN amounts; approved invoice evidence stays distinct.
- No physical, historical snapshot, Stock journal or CUMP change. Combined acceptance fixtures/scenarios prepared NOT RUN.

## Valeur actuelle du stock documentée — #1007

- Correction financière entreprise EUR, justificatif article et empreinte du solde, quantité physique inchangée. Historique immuable, idempotence et contrôle financier existant.
- Écriture DECLARED et solde atomiques sous verrou global CUMP ; valeur historique inconnue conservée. Aucune ventilation de facture tardive ni activation.
- Migration/requêtes/retour arrière compilés dans ROLLBACK sur Test/Prod, gardes #983 conservées ; recette commune préparée NON EXÉCUTÉE.

## Dossier replenishment objective — #1113

- Read the original anticipated contract target in the OF dossier instead of requiring the planner to type it again. Preserve customer promises, earlier internal dates, committed slots, and dossier completeness.

## 2026-10-10 — #1116

- Commande client : conserver les dates civiles lors de la duplication ; éviter HTTP500 dû au passage DATE PostgreSQL vers String(Date). Lecture ISO dédiée, sans mutation des délais sources ni reprise des réservations/AR.

## 2026-10-10 — #1119

- Accusé de réception : afficher et archiver le délai de livraison de chaque ligne, sans décalage de jour ni réécriture des anciens AR.

- #1121 : mesurer les libellés du bandeau PDF pour éviter le chevauchement des références longues.

## 2026-10-10 — #1124

- Livraison : permettre plusieurs BL partiels successifs sur une réservation existante ; conserver les allocations historiques et l’unicité par ligne, sans modifier les limites ou mouvements de stock. Migration transactionnelle avec préflight, vérification et retour arrière protégé.
