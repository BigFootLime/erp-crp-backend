# T6 — Kilomètres : preuves

Objectif : déclaration de kilomètres par le salarié + validation responsable, avec réfs métier
(affaire/client/fournisseur) optionnelles, statut, audit, anti-IDOR. Issue #119.

## Livré

- **Cycle** : `DRAFT → SUBMITTED → VALIDATED | REJECTED` (transitions gardées côté SQL).
- **Salarié (anti-IDOR)** : `POST /kilometers` (employé dérivé de `req.user`, JAMAIS du corps),
  `GET /kilometers/me`, `PATCH /kilometers/:id/submit` (ne soumet que SES déclarations DRAFT).
- **Responsable** : `GET /kilometers/team` (périmètre manager / RH), `PATCH /kilometers/:id/validate|reject`
  (uniquement si SUBMITTED ; hors périmètre → 403). Audit sur chaque écriture.
- **Distance** : l'écart d'odomètre prime (arrondi 2 déc., jamais négatif) ; sinon distance saisie.
- **Réfs douces** : `affaire_id` (bigint), `client_id`/`fournisseur_id` (int) — sans FK dure (comme T1).
- **Véhicules** : `GET /kilometers/vehicles` (picker) + `POST /admin/vehicles` (privilégié).
- **Frontend** : « Mes kilomètres » (déclarer/soumettre) + « Kilomètres équipe » (valider/refuser, gate rôle).
- **Pas de géolocalisation continue** : uniquement lieux texte + odomètre saisis.

## Tests (7 verts) — suite backend **248 / 49 fichiers**, `tsc` 0

`t6-km.test.ts` : createKmSchema refuse `employee_id` (anti-IDOR) + odomètre incohérent ;
`computeDistanceKm` (odomètre prime / distance / jamais négatif) ; `createMyKmEntry` (employé = token,
audit) ; soumission ownership 403 ; DRAFT→SUBMITTED puis 409 ; validation hors périmètre 403 / RH VALIDATED ;
validation d'une non-soumise → 409.

## Smoke SQL cerp_test (BEGIN…ROLLBACK, 0 résidu)

```
0 CREATE: km cree (distance 42.5, refs douces)
1 SUBMIT: rows=1 (attendu 1)
2 VALIDATE: rows=1 (attendu 1)
3 NON_REPLAY: rows=0 status=VALIDATED (attendu 0 / VALIDATED)
4 TEAM_SCOPE: matches=1 (attendu 1)
```

## Reprise d’un trajet sur téléphone

L’envoi direct requiert un véhicule actif. Un brouillon peut rester sans véhicule. Son auteur peut le compléter au moment de la soumission par `PATCH /time-clock/kilometers/{id}/submit`. L’API accepte un corps sans champ si le véhicule est déjà renseigné. Un autre véhicule ne peut pas écraser le choix précédent. Une ancienne déclaration déjà soumise sans véhicule reste soumise à une décision explicite. Le responsable peut la refuser pour demander au salarié de la refaire.

Le client joint un UUID v4 `request_id` à chaque nouvelle déclaration. Cette clé devient l’identifiant du trajet. L’insertion et la trace d’audit partagent la même transaction. Une reprise ne renvoie le trajet existant qu’au même salarié pour le même contenu effectif et le même état. Un écart demande une relecture (409). Les anciens clients peuvent omettre la clé. Avec la clé, les compteurs acceptent une décimale, à la précision de la colonne. L’écran de déclaration accepte le point et la virgule pour une distance à deux décimales. Le salarié reste déduit de la session.

`GET /time-clock/kilometers/team` expose `is_own` pour identifier les lignes du responsable connecté. L’interdiction de traiter sa propre ligne reste appliquée côté serveur. Les états successifs sont contrôlés par les conditions des mises à jour SQL. La décision relit le taux daté, vérifie le salarié, le véhicule, la date et la distance et conserve la valorisation à six décimales. Les plafonds de consultation restent à 500 trajets.

La création, l’envoi et la décision prennent le verrou transactionnel partagé `hr:kilometer:closure` avant le contrôle de période. La clôture prend le verrou exclusif correspondant avant la prévalidation et l’insertion. Le périmètre de ce verrou est celui des trajets et des clôtures, y compris les clôtures collectives. Il ne couvre pas toutes les autres écritures RH.

Les contrôles locaux couvrent la double création, deux salariés, l’envoi concurrent, le refus d’un véhicule inconnu, l’auto-validation, le taux daté, la double validation et une clôture simultanée. Voir `src/__tests__/temps-deplacements-kilometres.postgres.test.ts` sur base PostgreSQL isolée, `src/__tests__/temps-deplacements-t6-km.test.ts` et `src/__tests__/temps-deplacements-operations.test.ts`.
