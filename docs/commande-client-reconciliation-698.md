# Commande client — rapprochement métier ligne par ligne (#698)

## Décision

La commande client reste l'agrégat commercial autoritaire. Le nouveau parcours ne crée ni moteur de commande, ni Article parallèle : il enrichit chaque `commande_ligne` avec la version technique retenue et la preuve structurée de l'arbitrage entre les sources disponibles.

Les sources présentées sont :

- la commande reçue, saisie par l'opérateur ;
- le devis accepté, lorsqu'il existe ;
- le référentiel CERP de l'Article et de sa Pièce technique.

Une différence visible doit être arbitrée explicitement. La valeur choisie est celle persistée sur la ligne ; la décision et les instantanés des sources sont conservés séparément pour l'audit.

## Invariants

- Un Article conserve son identité entre les indices.
- `piece_technique_version_id` porte l'indice/révision choisi pour la ligne.
- Un flux v2 ne peut être enregistré qu'avec des lignes rapprochées.
- Le lancement d'un OF exige une version `APPLICABLE` et transmet cette version au moteur récursif existant.
- L'analyse et la réservation de stock utilisent uniquement les lots du même Article et de la même version. Un lot sans version n'est jamais consommé automatiquement par une ligne versionnée.
- Les commandes historiques restent lisibles et continuent à utiliser le comportement antérieur tant qu'elles n'ont pas été créées par le flux v2.
- Le prix retenu modifie la ligne de commande. La mise à jour éventuelle du prix de référence Article conserve son mécanisme séparé existant.

## Contrat HTTP

Le contrat de création/mise à jour accepte :

- `creation_flow_version: 2` au niveau de la commande ;
- `piece_technique_version_id`, `source_devis_ligne_id` et `reconciliation` sur chaque ligne.

`reconciliation` contient un statut, les instantanés affichés et les décisions champ par champ. Le serveur vérifie l'appartenance de la version à la Pièce de l'Article et la cohérence entre les valeurs retenues et la ligne persistée.

## Compatibilité aval

### Sauvegarde des lignes dans l’assistant

Les appels authentifiés `POST /api/v1/commandes` (201) et `PATCH /api/v1/commandes/{id}` (200) conservent les droits du module Commandes et le contexte d’entreprise courant. Le champ multipart `data` contient le JSON de la commande complète. Les pièces jointes restent dans `documents[]`.

Avec `return_line_ids: true` dans ce JSON, le reçu contient `id` et `ligne_ids`, tableau d’entiers positifs dans l’ordre exact de soumission. Sans cette option, le reçu conserve uniquement `id`. Pour deux lignes existantes 42 et 17 entre lesquelles on insère une ligne, un exemple fictif de reçu serait `{"id":20,"ligne_ids":[42,59,17]}`. Chaque ligne existante doit garder son propre `lignes[].id` au PATCH suivant. Une nouvelle ligne ou une copie ne porte aucun identifiant. Le serveur refuse un identifiant répété (400) ou étranger (409). Les identifiants omis désignent des suppressions lorsque les liens métier le permettent.

Le PATCH accepte `expected_updated_at` facultatif. Copier à l’identique la chaîne `commande.updated_at` obtenue sur la fiche. Si elle diffère de la version verrouillée, le serveur refuse la sauvegarde avec 409 `COMMANDE_PREVIEW_STALE`. Recharger et rapprocher les modifications. Une création sur contrat rejouée avec la même clé et les mêmes données métier restitue les identifiants par les liens de contrat conservés.

### Confirmation du lancement

`POST /api/v1/commandes/{id}/analyze-stock` renvoie `supply_plan_hash`. L’empreinte protège chaque ligne, son article, sa pièce et sa version, sa demande, sa couverture OLD et NEW, le manque et les décisions d’assemblage. Le disponible inutilisé est exclu. Lors de `POST /api/v1/commandes/{id}/generate-affaires`, renvoyer `expected_supply_plan_hash` et `expected_updated_at` de la décision examinée. Les clients existants peuvent omettre ces champs. Un 409 `COMMANDE_SUPPLY_PLAN_STALE` ou `COMMANDE_PREVIEW_STALE` exige une nouvelle lecture et une validation explicite. Une analyse antérieure à cette évolution peut devoir être renouvelée.

### Services existants

La génération d'affaires, les réservations, la création récursive des OF, les BL, les sorties de stock, les PDF et la facturation restent portés par leurs services existants. Cette évolution ajoute des gardes et transmet la version sélectionnée ; elle ne duplique aucun de ces moteurs.

