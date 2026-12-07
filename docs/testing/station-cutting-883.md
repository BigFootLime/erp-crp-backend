# Poste Découpe — #883 / WP-281

## Phase planifiée en attente de matière

Avec `material_only=true` et `include_blocked=true`, la file affiche aussi les phases de type `DECOUPE` de la gamme figée qui n’ont pas encore de besoin matière actif rattaché à leur version. Le dossier doit être valide, la phase ouverte dans la révision courante et le créneau engagé sur une machine ou un poste de la zone autorisée. Le nom de la phase ne suffit pas.

La ligne porte `material_preparation_required: true`, le statut `BLOCKED` et le motif `MATERIAL_PREPARATION_REQUIRED`. Elle ne peut pas être recommandée. Dans l’OF, ouvrir « Matière et achats », puis « Confirmer la matière » pour cette phase. La recherche par numéro ou identifiant reste possible. Le scan, la lecture du détail Découpe, le pointage et le débit conservent leurs contrôles. Dès qu’un besoin actif est rattaché, les conditions habituelles de disponibilité, de qualité et de réservation s’appliquent.

Les tests `station-worklist.postgres.test.ts` et `station-worklist.repository.test.ts` vérifient la visibilité avant et après rattachement, le filtrage des dossiers et créneaux invalides, la zone, le scan et l’absence de recommandation. Aucune migration.

Les routes `GET /production/station/cutting/:ofId/:operationId`, `POST …/scan` et `POST …/debits` utilisent la session atelier vivante. Le corps strict refuse une identité opérateur. Le contrôleur remplace l'acteur JWT par l'acteur de la session ; la commande matière vérifie appareil, session et opération, y compris avant un replay. Correction #889 : aucune machine sélectionnée dans la session n’est exigée. Un nouveau débit référence le pointage canonique actif de cet opérateur sur cet OF/OP, compatible avec la machine affectée à l’opération si elle existe. Une opération sans machine peut rester sans affectation ; les anciens pointages sans affectation d’OP restent utilisables.

Le serveur délègue aux propriétaires existants : identification pour l'étiquette active STOCK_LOT, matière pour réservations/stock/contrôles/rendements/idempotence, exécution pour la déclaration. Aucune table ni migration nouvelle. Les prix/catalogues/fournisseurs sont masqués sur cette surface. Le filtre `material_only` est appliqué avant la limite SQL de la file de travail.

L’adaptateur `POST …/execution` transmet démarrage, pause, reprise, arrêt et confirmation de fin au moteur canonique. L’acteur et l’audit viennent de la session tablette ; l’identité du compte JWT ne remplace pas celle du badge. Les hooks transactionnels revalident l’appareil, la session et le pointage nominatif avant effet et replay. L’affectation du démarrage vient de l’OF, jamais d’une machine arbitraire envoyée par l’écran. La fin accepte uniquement zéro nouvelle quantité : les bruts sont déjà déclarés par le débit matière. Réception/stock et compteurs restent propriétaires de leurs moteurs existants.

Recette commune à exécuter à la fin du chantier, selon instruction Keenan :

- Session fermée, expirée, tablette révoquée, machine changée entre lecture et commande : aucun nouveau débit.
- Opération différente dans le chemin/corps, sans besoin préparé, pointage incompatible avec la machine affectée à l’OP, ou pointage d'un autre opérateur : refus explicite.
- Session sans machine ou avec une ancienne sélection Atelier : les OF matière restent lisibles sans filtre ni alerte de machine choisie. Disponibilité de l’éventuelle machine de l’OF et couverture matière restent vérifiées au démarrage canonique.
- Étiquette inconnue/remplacée/autre type/lot non réservé : aucun mouvement ; la sélection manuelle d'une réservation reste possible.
- Même commande rejouée : même preuve et une seule sortie/déclaration ; même clé avec contenu différent : refus.
- Plusieurs débits de barres du même OF : origine/rendement distincts observés, limite globale 2 lots / 1 critique et couverture complète au démarrage conservées.
- Avant tournage : quantité potentielle ; solde au-delà de 150 mm après confirmation ; transfert conforme vers successeur validé ; fin avec zéro nouvelle quantité sans double déclaration.

Validation de publication : TypeScript et compilation PREPARE/EXPLAIN des sept requêtes réelles sous `cerp_app` sur Test dans une transaction annulée. Les cas Vitest sont préparés ; leur exécution et les scénarios métier sont différés à la recette commune.
