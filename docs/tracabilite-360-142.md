# Traçabilité industrielle 360 — backend (#142)

Frontend lié : `crp-systems-web#276`.
Décision cadre et architecture détaillée :
`crp-systems-web/docs/adr/ADR-0028-traceability-read-only-projection.md` et
`crp-systems-web/docs/architecture/tracabilite-industrielle-360.md`.

## Ce qui existe

```
src/module/traceability/
  domain/traceability-model.ts        types de nœuds, relations, libellés FR, preuve
  domain/traceability-policy.ts       12 capacités, visibilité par type, plafonds
  domain/traceability-graph.ts        moteur pur : BFS par niveau, cycles, budgets
  repository/traceability-neighbors   expansion BATCHÉE par type et par niveau
  repository/traceability-hydrate     hydratation batchée, code métier, masquage RGPD
  repository/traceability-search      recherche universelle UNION ALL bornée
  repository/traceability-quality     détection d'anomalies de données
  services/traceability-360.service   service unique (chain / expand / impact / legacy)
  services/material-consumption.automation.ts
  controllers, routes, validators, middlewares
```

## Routes

| Route | Capacité |
|---|---|
| `GET /api/v1/traceability/v2/capabilities` | `read` |
| `GET /api/v1/traceability/v2/search` | `search` |
| `GET /api/v1/traceability/v2/chain` | `read` |
| `GET /api/v1/traceability/v2/expand` | `read` |
| `GET /api/v1/traceability/v2/impact` | `impact` |
| `GET /api/v1/traceability/chain` | `read` — **contrat historique inchangé** |
| `GET /api/v1/asbuilt/lots/:id/preview` | `read` |
| `POST /api/v1/asbuilt/lots/:id/generate` | `asbuilt_generate` |
| `GET /api/v1/asbuilt/lots/:id/download/:docId` | `asbuilt_download` |

Aucune route n'écrit de donnée industrielle.

## Point d'attention pour la maintenance

**Convention d'arête.** `from` est toujours l'amont industriel, `to` l'aval, quel que soit le
sens de découverte. Le nœud d'ancrage (celui qu'on déplie) est donc `to` en parcours amont et
`from` sinon — voir `anchorOf` / `neighborOf` dans `traceability-graph.ts`. Toute nouvelle
requête d'expansion doit sélectionner `from_id` et `to_id` **dans le sens du flux**, et filtrer
dans son `WHERE` sur le côté qui se trouve dans la frontière.

Se tromper de sens produit un symptôme discret : le voisin n'est jamais ajouté au graphe, et la
branche apparaît vide au lieu d'échouer.

## Automatisation de la consommation matière

`recordMaterialConsumptionOnPost(client, …)` est appelée **dans la transaction** de
`repoPostMovement` (`src/module/stock/repository/stock.repository.ts`), juste après le passage
du mouvement à `POSTED`.

- Idempotente (`ON CONFLICT (stock_movement_line_id) DO NOTHING`).
- Bornée aux sorties `OUT` / `SCRAP` déclarant un OF **existant**.
- Compense sans effacer : les consommations du mouvement inversé passent en `COMPENSATED`.
- Une table absente (`42P01`) ou un droit refusé (`42501`) ne fait **jamais** échouer la
  comptabilisation de stock.

## Migration

`db/patches/20260726_tracabilite_360_142.sql` — additif, idempotent, transactionnel.
Support : `.preflight.sql`, `.verify.sql`, `.rollback.sql` (gardé : refuse de s'exécuter dès
qu'une consommation existe).

Appliqué et vérifié sur `cerp_test`, puis sur **`cerp_prod`** le 2026-07-26 après la
sauvegarde vérifiée
`/var/backups/cerp/cerp_prod_release_20260726-1615.dump` (37 706 913 octets).
La vérification production confirme les 19 colonnes, 14 contraintes, 15 index,
le trigger append-only, l'ownership et la lecture par `cerp_app`, avec zéro
backfill déduit. La migration est enregistrée dans `cerp_schema_migrations`
avec l'empreinte
`d4d8efdbf54855008956c1e5b0081d77cc38a10ce6feeb779ae4812f09f716d3`.

Rappel du runbook HYPERBOX2 : le patch réassigne explicitement
`of_material_consumptions` à `cerp_app`, sans quoi le rôle applicatif reçoit un `42501` qui
devient un 500 côté API.

## Liens de consommables et périmètre historique · version candidate du 29 décembre 2026

Une sortie partielle sur réservation produit son propre mouvement. La quantité totale réservée et le dernier identifiant de mouvement ne suffisent pas à reconstituer les prélèvements. Chaque lien est rapproché de la commande de consommation enregistrée, du reçu de stock, de l’OF, du besoin, de l’article, du lot et de l’unité. Les mêmes identifiants sont utilisés dans les deux sens de parcours. Un lien incomplet n’est pas deviné. L’écriture de consommation matière validée prime sur une simple déclaration.

Une réception groupée peut correspondre à plusieurs commandes. Le parcours remonte alors par la ligne de commande et la ligne de réception réellement associées. Afficher l’origine d’un mouvement ne doit pas ouvrir tous les achats du fournisseur ou tous les OF de la version de pièce. Une recherche directe de ce fournisseur ou de cette version donne accès à leur périmètre propre, selon les permissions. Une date d’observation borne aussi les événements visibles si la période de recherche se termine plus tard.

La reprise d’une consommation antérieure peut relier un lot à un OF via une preuve d’ouverture vérifiée. Aucun mouvement de stock rétroactif n’est ajouté. Les vérifications PostgreSQL se trouvent dans `mes-consumables.postgres.test.ts` et `wip-material-opening.service.pg.integration.test.ts`.

## Retours de sous-traitance, dossiers de lot et justificatifs de l’OF

La réception normale d’une barre ne crée pas de non-conformité. Ce parcours concerne exclusivement la quantité explicitement mise à part sur le retour d’une commande sous-traitée. La réception identifie la ligne, le départ, l’OF et le mouvement d’entrée dans l’emplacement isolé. Le dossier et le graphe s’appuient sur les mêmes relations. Un lot isolé ne reçoit ni les quantités produites, ni les réceptions, ni les contrôles d’un autre lot du même OF.

- La quantité initiale et le solde portent l’unité de la non-conformité. Seuls les mouvements effectivement enregistrés, non compensés, du même lot et de la même décision diminuent le solde. Un statut technique de quarantaine peut subsister sur une fiche épuisée.
- Le rebut et le retour fournisseur consomment leur quantité propre. La réintégration par dérogation exige la référence de l’accord client, l’approbation par une autre personne, la consommation de cet accord et la concordance avec la décision de libération. Le transfert à l’opération suivante garde sa confirmation distincte.
- Un relevé de valeurs, un autocontrôle rempli ou un certificat matière ou de traitement déposé sur l’OF est une pièce justificative. Son dépôt ne modifie ni l’indice, ni le plan, ni l’avis de libération. Le graphe nomme la preuve à partir de sa classe et du rôle sur l’OF. Seule la version d’autocontrôle retenue lors de la séparation peut être désignée comme preuve de séparation.
- Les documents téléchargés par la GED sont limités à une version dont les liens et le parent sont autorisés. Un doublon hors de ce périmètre reste anonyme. Un raccourci de récupération est disponible après un refus sur le même OF uniquement si le document et son parent sont uniques, la classe et le rôle correspondent, et la version courante est applicable et issue d’une analyse saine. La copie temporaire d’un doublon sain reste distincte de l’original. Son retrait est journalisé seulement si sa session initiale est toujours en attente sans autre intervention.

### Versions PDF

La génération accepte une clé UUID facultative `idempotency_key` pour identifier la demande. L’interface conserve la clé, la note et le signataire prévu en cas de réponse interrompue. Le service vérifie la demande pour le lot et l’auteur, puis refait la vérification sous le verrou transactionnel de numérotation. Une réponse déjà enregistrée rend les identifiants de la version originale. La réutilisation de la clé avec un autre contenu ou une version révoquée renvoie 409. Les anciens clients restent compatibles.

Le PDF préparé est conservé dans `asbuilt-staging` sur le volume des documents. Si le déplacement final échoue après validation en base, le téléchargement autorisé contrôle la taille et l’empreinte puis réessaie de publier les mêmes octets. L’accès exige la correspondance entre le lot, la version générée et le document. Une empreinte incohérente entraîne un refus et doit être investiguée. Préserver la zone de préparation avec le coffre lors des sauvegardes. Une erreur de communication à la validation exige de vérifier la version en base avant toute suppression manuelle de fichier de préparation.

Les contrôles utilisent `asbuilt-142.hardening.test.ts`, `ged-antivirus-quarantine.test.ts`, `subcontract-work-packages.postgres.integration.test.ts`, `mes-chain-audit.postgres.test.ts` et les deux variantes de `e2e/mes-non-conformity.spec.ts`. Un diagnostic d’historique doit conserver les mouvements et les versions archivées, y compris les anciens noms de fichiers.

## Recherche d’un OF terminé

Les recherches `157`, `000157`, `OF 157` et `OF-157` comparent la séquence
du numéro métier, même après clôture. Les correspondances de séquence passent
avant les sous-chaînes, puis l’année la plus récente vient en tête. L’identifiant
interne ne sert qu’à ouvrir le dossier retenu. Les résultats restent filtrés
par les droits et les familles demandées.

Une affaire historique sans colonne `numero` garde sa référence grâce à
`affaire-identity.sql.ts`. Sur erreur de schéma ou de droit d’une branche SQL,
la recherche isole les sources défaillantes dans le même périmètre et renvoie
`partial: true` et les `searched_types` effectivement disponibles. Le client
signale la recherche incomplète et laisse le choix explicite. Une erreur
générale ne doit pas être interprétée comme une liste vide.

Dans le détail Stock, la comparaison de la référence documentaire des
mouvements de réception et de transfert accepte `stock_movements.doc_id` de
type UUID ou texte. Les vérifications d’intégrité, de lot et de quantité
restent applicables. Aucune conversion physique de colonne n’est nécessaire.
