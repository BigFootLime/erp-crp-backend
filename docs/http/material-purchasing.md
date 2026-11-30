# Achats de matière

La préparation enregistre les quantités à approvisionner dans le tableau **Commerce fournisseur → Besoins matière**. La sélection des barres physiques et leurs réservations utilisent le stock de l’OF. Le besoin d’achat conserve l’article, la section, la quantité d’achat, la part affectée à l’OF, la longueur de barre et l’échéance. Le tableau reste accessible après la validation du planning.

**Mettre en commande** crée le brouillon fournisseur classique à partir des besoins sélectionnés. L’appel d’offres conserve une copie des lignes, avec leurs paliers et leurs échéances. Lors de l’envoi, le PDF commun est figé et chaque fournisseur reçoit son propre message. Les envois réussis gardent leur preuve et sont ignorés lors d’une relance. La messagerie commerciale réglée en mode test reprend le routage de recette CERP.

La réception accepte les PDF et les captures PNG, JPEG et WebP jusqu’à 10 Mio. Les fournisseurs d’un même appel peuvent répondre indépendamment. L’attribution retient un palier chiffré par ligne chez un fournisseur et crée une seule commande brouillon. Une quantité retenue inférieure au besoin d’OF remet le reliquat dans les besoins matière. Les réponses et pièces jointes des autres fournisseurs restent saisissables après l’attribution.

Toutes les routes sont sous `/api/v1/commandes-fournisseurs/material-purchasing`. Elles utilisent les droits du module Commandes fournisseurs, avec les capacités Prix pour les réponses et Envoi pour l’expédition.

| Méthode et chemin | Données |
| --- | --- |
| GET `/needs` | `{ needs, hasMore }`. Paramètres optionnels `page` et `limit`. |
| POST `/needs/order` | `{ needIds, supplierId }` → `{ commands: [{ id, code }] }`. |
| DELETE `/needs/{id}` | Retrait d’un besoin ouvert, réponse 204. |
| GET `/rfqs` | `{ rfqs, hasMore }`. Paramètres optionnels `page` et `limit`. |
| POST `/rfqs` | `{ title, currency?, lines: [{ needId, quantities, due }], supplierIds }` → appel créé. La devise par défaut est EUR. |
| GET `/rfqs/{id}` | Appel, lignes, paliers, fournisseurs, pièces et prix reçus. |
| GET `/rfqs/{id}/pdf` | Aperçu PDF puis exemplaire figé après tentative d’envoi. |
| POST `/rfqs/{id}/suppliers` | `{ supplierIds }` → appel mis à jour. |
| POST `/rfqs/{id}/send` | Envoi individuel, avec résultat par fournisseur. |
| PUT `/rfqs/{id}/suppliers/{supplierId}/response` | `{ offers: [{ tierId, price, delay, supplierReference }] }`. Prix unitaire HT et délai en jours. |
| POST `/rfqs/{id}/suppliers/{supplierId}/attachment` | Fichier multipart `file`. |
| GET `/rfqs/{id}/suppliers/{supplierId}/attachment` | Téléchargement de la dernière pièce reçue. |
| GET `/rfqs/{id}/suppliers/{supplierId}/attachments/{attachmentId}` | Téléchargement d’une pièce archivée. |
| POST `/rfqs/{id}/award` | `{ supplierId, tierIds }` → `{ rfq, commands }`. |
| POST `/rfqs/{id}/cancel` | Clôture sans commande et retour des lignes au tableau des besoins. |

La recette HTTP de ce parcours est dans `src/module/commande-fournisseur/repository/material-purchasing.postgres.test.ts`. Elle utilise PostgreSQL jetable, trois besoins initiaux, un appel sur deux sections et un reliquat après attribution partielle, trois fournisseurs fictifs et une capture de messagerie sur loopback. Elle relit les lignes du bon et leurs affectations en SQL. Les vérifications de préparation existantes couvrent l’affectation des achats attendus et le passage au registre sans création automatique de brouillon.
