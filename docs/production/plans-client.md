# Plans client et autorisations de livraison

## Préparer la bascule

1. Identifier les versions Web et API en service, préparer leur retour arrière et une sauvegarde restaurable hors Git. Répéter sur une base isolée. Qualifier la paire Web et API ensemble, y compris les applications clientes qui créent des pièces.
2. Exécuter [le diagnostic en lecture seule](../../db/patches/support/20261221_client_plans.preflight.sql). Examiner les collisions de codes entre pièces, les lots sans rattachement et les suffixes ambigus. Ne pas convertir automatiquement les anciens compteurs en versions client.
3. Suspendre les écritures métier pendant la bascule. Exécuter [la migration transactionnelle](../../db/patches/20261221_client_plans.sql) via le circuit des patchs de l’ERP. Le délai de prise de verrou est de quatre secondes. Les modifications de structure et de déclencheurs nécessitent des verrous exclusifs. Les index concernent les nouvelles tables, sans reconstruction de l’historique des lots. En cas de contention laisser la transaction s’annuler et reprendre en fenêtre calme.
4. Exécuter [les vérifications](../../db/patches/support/20261221_client_plans.verify.sql). Déployer l’API et le Web compatibles avant la reprise des écritures. Vérifier la création avec version et sans version, la publication après contrôle GED, la recherche par ancien code, la compatibilité des lots et le blocage après retrait.

## Règles à préserver

- Les nouveaux plans client renseignent une version textuelle ou déclarent explicitement son absence. Un ancien enregistrement indéterminé reste distinct de ce choix. Le champ historique version_interne ne fournit plus de numéro aux nouvelles copies.
- Le GET du bilan et le POST des décisions utilisent le chemin `/pieces-techniques/:id/versions/:versionId/plan-review`. Le serveur refuse un bilan périmé. Les accords et événements sont conservés. Une correction de plafond ne peut soustraire des quantités déjà affectées.
- La réservation verrouille les accords concernés dans l’ordre des identifiants. Le solde est calculé à partir des réservations et consommations. Ne pas supprimer une réservation pour corriger l’accord. Employer le circuit métier de libération.
- Un OF gelé conserve son dossier. Une reprise automatique en préparation est limitée au brouillon non figé. Une décision de suspension bloque les démarrages et reprises. Un pointage en cours doit être arrêté par le circuit atelier habituel.

## Revenir en arrière

Avant toute écriture utilisant les nouvelles colonnes et tables, le [retour arrière protégé](../../db/patches/support/20261221_client_plans.rollback.sql) peut être exécuté avec les services arrêtés et les anciennes révisions prêtes. Aligner le registre des migrations selon le circuit d’exploitation. Après des écritures, ne pas forcer le script. Bloquer les flux concernés, conserver une sauvegarde et préparer un correctif en avant ou une restauration coordonnée avec réconciliation des mouvements.
