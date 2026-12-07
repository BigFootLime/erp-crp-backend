# API Facturation, avoirs et paiements — issue #227

Préfixe : `/api/v1`. Toutes les routes sont authentifiées et protégées par une
capacité Finance exacte. Toutes les mutations de workflow exigent
`Idempotency-Key` (8 à 200 caractères).

Le rôle `Administrateur Systeme et Reseau` dispose de toutes les capacités
Finance. Les autres rôles restent évalués par capacité et les rôles inconnus
sont refusés. Cette autorisation ne désactive ni la séparation des tâches sur
un même document ni les écritures d'audit.

## Facture

Le contrat conserve la version HTTP `/api/v1`. Il n'existe pas de route
workflow v2 implicite : `preview_version: 1` versionne le calcul serveur, les
mutations portent `expected_version` pour le verrou optimiste et les réponses
de commande exposent `row_version`. Cette livraison ne modifie donc ni les
URLs ni les payloads déjà consommés par le frontend.

- `GET /factures/workflow/eligible-sources`
- `POST /factures/workflow/preview`
- `POST /factures/workflow/drafts`
- `POST /factures/workflow/:id/request-validation`
- `POST /factures/workflow/:id/validate`
- `POST /factures/workflow/:id/issue`

`eligible-sources` retourne uniquement des lignes de BL `SHIPPED` ou
`DELIVERED`. Une commande `INTERNE` est exclue de la liste, de l'aperçu et de
l'émission, y compris pour un ancien brouillon. Les lignes incomplètes restent
visibles avec des `blockers` typés ; elles ne peuvent pas produire de brouillon.

L'aperçu reçoit le client, la devise, les lignes source BL, les quantités et
l'échéancier. Pour une échéance unique, le montant absent est rempli par le
total TTC calculé par le serveur. Le brouillon exige le `preview_hash`.
Validation et émission portent `expected_version`; l'émission porte également
le hash et `confirm: true`.

Sans acompte réglé, l'instantané fiscal immuable n'inclut pas de rubrique de
lettrage d'acompte. Lorsqu'un lettrage existe, il est conservé tel quel dans
l'instantané et dans l'archive PDF autoritative : aucune valeur `undefined`
n'est admise par la canonicalisation qui protège cette archive.

Les routes de consultation des PDF officiels de factures et d’avoirs
valident ensemble le numéro interne et l’UUID du document. Le règlement
partiel ou complet conserve l’accès au PDF émis. Pour un avoir, la relecture
du brouillon normalise les identifiants PostgreSQL avant de vérifier
l’empreinte. L’émission omet les données de TVA d’acompte sans objet.

Statuts : `DRAFT → PENDING_VALIDATION → APPROVED → ISSUED`. Les états de
paiement sont dérivés des allocations; une facture émise n'est jamais
réécrite ni supprimée.

## Avoir

- `GET /avoirs/workflow/invoices/:id/eligible-lines`
- `POST /avoirs/workflow/preview`
- `POST /avoirs/workflow/drafts`
- `POST /avoirs/workflow/:id/request-validation`
- `POST /avoirs/workflow/:id/validate`
- `POST /avoirs/workflow/:id/issue`

Chaque ligne reste rattachée à une ligne de facture émise. Le serveur soustrait
les quantités déjà créditées sous verrou et refuse tout dépassement. Le motif
codifié et son explication sont obligatoires.

## Paiement

- `GET /paiements`
- `GET /paiements/:id`
- `POST /paiements/workflow/register`
- `POST /paiements/workflow/:id/allocations`

Les montants sont des chaînes décimales exactes. L'enregistrement accepte zéro
ou plusieurs allocations `FACTURE`/`ECHEANCE`; chaque allocation contrôle le
client, la devise, le disponible du paiement et le solde de la cible dans la
même transaction. Un paiement enregistré est immuable et ne se supprime pas.

Le filtre `GET /paiements?unallocated=true` retient tout règlement net dont le
disponible (`montant − allocations`) est strictement positif, y compris une affectation
partielle. Les règlements rejetés/extournés et les rattachements directs hérités sans
allocation en sont exclus. Pour ces derniers, les lectures liste/détail projettent le
statut `ALLOCATED` sans modifier leur statut brut historique en base.

## Garanties transactionnelles

- reçu d'idempotence et hash de requête par acteur;
- verrous ordonnés sur sources, documents, échéances et cibles;
- séquence légale par type/entité/année, verrouillée sans `MAX()+1`;
- totaux exacts `BigInt`, quantité 3 décimales, prix/taux 4, monnaie 2,
  arrondi half-up documenté comme règle technique à valider;
- snapshot client/émetteur/lignes/totaux et PDF version 1 avec SHA-256;
- journal Finance, audit global et outbox écrits dans la transaction;
- aucune facture créée automatiquement depuis commande, OF, réception, stock,
  expédition ou `DELIVERY.SHIPPED`.

## Activation

Le patch `db/patches/20260725_facturation_payments_227.sql` ne crée aucune
politique ni séquence active. Finance et Juridique doivent valider puis
configurer ces lignes sur `cerp_test` avant toute recette d'émission. Aucune
migration n'a été exécutée pendant l'implémentation.

### Configuration administrée

- `GET /factures/configuration?year=YYYY` expose uniquement l'état de
  préparation : émetteurs, complétude des mentions légales, politique active,
  séquences et bloqueurs. Les coordonnées bancaires ne sont jamais retournées.
- `POST /factures/configuration/activate` crée atomiquement une politique et sa
  séquence `FACTURE` obligatoire, avec une séquence `AVOIR` optionnelle.
- `POST /factures/configuration/sequences` ajoute une séquence annuelle
  manquante à l'émetteur de la politique active.

Ces mutations exigent `settings_manage` et `confirm: true`, verrouillent la
configuration, écrivent l'audit global et restent create-only : aucun numéro,
préfixe, compteur ou historique existant n'est réinitialisé. Les chevauchements
de politique, les scopes de séquence déjà présents et les mentions légales
incomplètes sont refusés. L'écran d'administration rend ce paramétrage
possible ; il ne vaut ni validation Finance/Juridique ni activation implicite.
