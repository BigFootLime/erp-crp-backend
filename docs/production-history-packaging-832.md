# Historique et conditionnement — L6 / 832

Les lots OLD conservent leur origine et leur version physique. Le dossier de lot permet d’ajouter des références UNC, Windows ou HTTPS sans authentifiants, avec type, auteur, date, motif et clé de confirmation. Ces références sont immuables, restent liées au lot après livraison et figurent dans le snapshot du pack. Elles constituent des références externes, pas une généalogie ni une empreinte du fichier distant.

La livraison OLD n’invente aucun contrôle rétroactif. Le lot doit être libéré et posséder sa référence serveur ; les NC, quarantaine et contrôles CERP actuels restent bloquants. Les exigences documentaires restent vérifiées par type ; une référence historique typée peut couvrir l’exigence de son lot. Les documents exigés au niveau de toute la livraison restent obligatoires. La validation particulière d’un ancien indice utilise la décision de réemploi OF existante, signée et limitée à la quantité décidée.

La création d’une version depuis une source conserve `copied_from_version_id`. Une évolution MINOR conserve le même indice client et confirme l’interchangeabilité lors de publication. Une modification MAJOR, même forcée au même indice, coupe cette compatibilité automatique. La vue 832 traverse uniquement des liens mineurs validés. L’analyse et la réservation des commandes partagent un seul registre physique entre révisions compatibles et plusieurs lignes ; la version des lots n’est jamais réécrite.

Le dossier de version porte un conditionnement GLOBAL, UNIT ou LOT avec quantité entière. La préparation d’OF en fige la règle dans son snapshot. Un OF antérieur sans règle demande une reprise explicite avec motif. Le conditionnement travaille sur les quantités reçues d’un seul OF et sur le stock physique restant, après vérification de la libération qualité. Chaque portion conserve l’identité imprimée, le hash technique, l’auteur et le motif. Une série est limitée à 1 000 étiquettes ; les grandes quantités unitaires se préparent en plusieurs séries. Les QR sont reconnus par le module d’identification et renvoient au lot ; aucun mouvement n’est créé par un scan. Annuler un conditionnement ajoute une décision immuable et invalide ses QR. Les réimpressions enregistrent une intention, sans prétendre prouver l’impression matérielle.

Les champs de gamme deviennent « temps par pièce » et « temps de réglage ». Le stockage passe à six décimales d’heure pour préserver la minute saisie. Les coefficients et quantités de base historiques sont conservés ; une normalisation explicite reprend leur produit dans le temps par pièce. Les nouvelles opérations utilisent 1/1. Aucun ancien temps n’est recalculé en masse.

Validation de livraison : compilation TypeScript des deux dépôts, compilation SQL 832 et migration isolée préflight/apply/verify, puis builds Linux et contrôles de démarrage/version. Les tests domaine ajoutés et la recette globale L0–L7 sont réservés à la fin à la demande de l’utilisateur.

## Colis déjà affectés à une commande

Le conditionnement vérifie le stock physique, les quantités déjà conditionnées
et la décision qualité sous verrou. Une réservation valide déjà couverte
n’est pas décomptée une seconde fois lors de la mise en colis. Une quarantaine
reste bloquante. Les autres opérations de stock et de réservation conservent
leurs règles.

Une impression, une réimpression ou un téléchargement passe par
`POST …/packaging/:id/print-intents` avec une clé d’idempotence et un motif.
Le QR `CERP-PACK:<uuid du conditionnement>:<rang>` est identique sur le PDF
et sur l’étiquette Brother. Le rang commence à 1 et doit exister dans les
portions du conditionnement actif. Le lecteur valide les droits, le colis,
la quantité et le lot en base. Un conditionnement annulé et un rang inexistant
ne donnent pas de lien. Ni le scan ni la réimpression ne recréent la réception.
