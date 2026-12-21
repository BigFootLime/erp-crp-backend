# Finalisation de la pièce technique et données d’atelier

## Enregistrement définitif

Le brouillon et les anciennes routes de publication conservent leurs effets. L’enregistrement définitif appelle `POST /pieces-techniques/:id/versions/:versionId/finalize` après authentification et contrôle d’accès au module. Les trois habilitations sont cumulatives, y compris si la gamme est absente ou incomplète.

| Habilitation effective | Acte autorisé | Refus HTTP 403 |
| --- | --- | --- |
| `can_write` | Activer une fiche brouillon | `PIECE_WRITE_FORBIDDEN` |
| `can_validate` | Rendre la version applicable | `PIECE_VERSION_APPROVAL_FORBIDDEN` |
| `gamme_publish` | Publier une gamme complète | `METHODES_CAPABILITY_REQUIRED` |

Le serveur détermine `can_write` et `can_validate` avec la même politique que `GET /pieces-techniques/permissions`. La publication de la gamme réutilise la garde Méthodes. Les autorisations sont évaluées avant toute transaction. Aucun indicateur envoyé par le navigateur ne les remplace.

| Champ | Valeur |
| --- | --- |
| `expected_updated_at` | Valeur exacte renvoyée par la lecture de la version cible |
| `expected_applicable_version_id` | Identifiant confirmé de la version remplacée, ou explicitement `null` pour la première publication |
| `gamme_id` | Facultatif, uniquement pour une gamme de la version cible |

En l’absence de choix explicite, le serveur sélectionne la gamme courante ou l’unique gamme non obsolète. Un choix ambigu, un identifiant étranger ou une version modifiée impose une relecture (409). Une ancienne gamme du même indice reste sur sa propre version. Une édition avec reprise de gamme doit utiliser la copie du brouillon.

L’activation du brouillon, l’historique, les publications et leurs traces d’audit font partie de la même transaction. Toute erreur annule la transaction. La publication appelle le même service transactionnel que la publication manuelle. Les [contrôles des plans clients](plans-client.md) s’appliquent aux imports, y compris le document, l’impact, le bilan et les décisions sur les commandes, les OF et les accords. La finalisation ne sélectionne aucun accord ni aucune action sur un OF à la place du responsable. Elle ne modifie pas les instantanés existants.

Le résultat contient `version`, `gamme_id`, `gamme_status` et `blockers`. Une version publiée est applicable dans les trois cas suivants.

| État de gamme | Suite |
| --- | --- |
| `APPLICABLE` | Gamme déjà applicable ou publiée après validation |
| `INCOMPLETE` | Gamme conservée en préparation. Présenter les messages de `blockers` |
| `MISSING` | Aucune gamme. Signaler qu’elle reste à créer |

## Opération et OF

Le numéro usuel conserve les règles de la famille machine. `programme_ponctuel` est une chaîne indépendante, facultative, de 60 caractères maximum. L’omission lors d’une modification conserve la valeur et `null` l’efface. Seul le numéro usuel satisfait une obligation de programmation. Appliquer le [patch programme ponctuel](../database-patches.md#programme-ponctuel) avant cette API.

Les nouvelles opérations d’OF reprennent les deux valeurs. Le planning ne reçoit aucun champ supplémentaire. Les projections d’atelier exposent `plan_reference`, `indice_externe` et `designation_piece` depuis la définition figée en priorité. La disponibilité conserve ses règles métier. Les bonnes amont sont exposées par prédécesseur dans `predecessorGoods`, avant conversion. `predecessorGoodQuantity` vaut la quantité du prédécesseur unique ou `null` pour une entrée ou une convergence.

Chaque échéance de `delivery_affairs` donne `remaining_quantity`, le reste client, et `of_share_quantity`, la part encore attendue de cet OF. Les expéditions déduisent les pièces livrées. Une simple réservation reste à livrer. Une attribution incertaine en cas de partage entre OF donne `null` et doit être signalée. La quantité à affecter `quantity_to_allocate` reste distincte.

## Articles matière

La validation est effectuée à l’écriture de l’article, après fusion des champs modifiés. Elle ne bloque ni la consultation ni la prévisualisation des anciennes fiches. Les dimensions requises sont des millimètres entiers strictement positifs. Le rond demande le diamètre, le tube le diamètre et l’épaisseur, le plat la largeur et l’épaisseur, l’hexagone la cote sur plats et les autres profils la largeur, la hauteur et l’épaisseur. Hors barre à découper, la longueur de brut s’ajoute à ces dimensions. L’erreur 422 `MATERIAL_DIMENSIONS_REQUIRED` précise les champs concernés. Le préfixe Ø de la désignation ne change jamais le code article.
