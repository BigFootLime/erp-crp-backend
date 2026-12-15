# Mise à jour des parcours vérifiés le 14 décembre 2026

## Portée

Le couple Web et API doit être qualifié sur une copie de la structure cible. La version précédente est la 2.1.72, qui inclut déjà les réglages Atelier. L’état du service et les numéros effectivement publiés sont contrôlés séparément. Une simulation locale n’est pas une preuve de mise en service.

Les nouvelles routes de consultation suivent les habilitations existantes. L’administration du portail utilise la session ERP. Les consultations du portail externe gardent leur propre authentification. Le planificateur destinataire d’une notification reçoit les données utiles à l’analyse du délai. Les décisions commerciales restent protégées par les droits ADV.

La préparation d’un bon manuel peut filtrer les réservations intactes par `manual_commande_ligne_id`. La transaction relit la ligne, le lot, la quantité, l’origine et le statut avant affectation. Un changement impose de relire la préparation. Les départs successifs utilisent des confirmations distinctes.

## Schéma et données

Les cinq fichiers ci-dessous sont les seuls ajouts destinés aux bases de service de ce lot. Les fichiers de `db/e2e` concernent uniquement les jeux d’essai. Conserver les options de regroupement et d’assemblage existantes.

| Patch préfixé par 20261214 | Effet attendu | Contrôle |
| --- | --- | --- |
| `article_commerce_counter` | Ajout du compteur de négoce, en tenant compte des codes existants | Vérifier les droits des rédacteurs existants et la prochaine valeur |
| `commercial_ttc_after_ht` | Quand l’expression historique est reconnue, conserver le TTC existant et calculer la TVA sur le HT arrondi lors d’une insertion ou d’un changement monétaire | Comparer les lignes antérieures, puis vérifier sur copie que 10 × 12,35 € moins 5 % donne 117,33 € HT et 140,80 € TTC à 20 % |
| `machining_series` | Une phase référente pour un créneau commun et une ventilation par OF | Vérifier la clé étrangère, l’index partiel et les groupes simples préexistants |
| `order_workshop_priority` | Distinguer une priorité issue de la commande d’un choix atelier | Contrôler que les créneaux réservés restent inchangés et que les choix manuels sont préservés |
| `subcontract_sorted_completion` | Prendre en compte les quantités transférées et les écarts justifiés au solde | Vérifier la fonction, la contrainte, le maintien des contrôles qualité et la proposition de complément si nécessaire |

## Contrôles de livraison

1. Vérifier les empreintes des deux révisions, la cible de chaque connexion et l’inventaire des patches appliqués. Comparer les définitions de colonnes, les fonctions et les rôles au précontrôle. Mesurer la taille des tables et les transactions longues avant la prise de verrous.
2. Conserver une sauvegarde vérifiée indépendante du dépôt et identifier le couple précédent. Répéter la séquence sur un environnement fictif avant la fenêtre de livraison. Employer le lanceur du dépôt sur le périmètre autorisé. Les vérifications de `db/patches/support` complètent la lecture du registre.
3. En cas d’écart, d’attente de verrou excessive ou d’échec, interrompre la progression et relever le dernier patch validé par base. Ne pas modifier le registre à la main. Chaque patch est transactionnel, la série entière ne constitue pas une transaction commune aux trois bases.
4. Vérifier le trafic Web et API, le rendu des documents, la séparation entre bases et la disponibilité des canaux avant de publier les installateurs. Vérifier que les versions publiées proviennent du même Web.
5. Pour un retour applicatif, empêcher les écritures concurrentes sur les parcours touchés. Relire le schéma effectivement présent et les premières données écrites. Éviter qu’un ancien client traite une série commune comme deux pointages indépendants. Conserver les données de calcul des montants et les compteurs. Une restauration de données ou de déclencheurs demande une procédure qualifiée et son autorisation propre.

Le critère de reprise inclut les réconciliations de mouvements et de soldes, les dossiers officiels, les décisions qualité et les engagements clients. Le rejeu complet de recette est indépendant de la livraison.
