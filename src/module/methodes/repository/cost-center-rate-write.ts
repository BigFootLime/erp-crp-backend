import type { PoolClient } from "pg";

import { HttpError } from "../../../utils/httpError";
import { assertRateSupersedes } from "../domain/methodes-policy";

type Query = Pick<PoolClient, "query">;
type Candidate = {
  centerId: string;
  amount: number;
  currency?: string;
  from: string;
  through?: string | null;
};
type Period = { id: string; date_effet: string; date_fin: string | null };

/** Same rules for a quote of the impact and for the final write under the center lock. */
export async function inspectRateChange(
  tx: Query, next: Candidate, channel: "methodes" | "reference", lock = false,
) {
  if (!Number.isFinite(next.amount) || next.amount <= 0 || next.amount > 100_000
    || Math.round(next.amount * 10_000) / 10_000 !== next.amount) {
    throw new HttpError(422, "RATE_AMOUNT_INVALID", "Indiquez un taux positif avec 4 décimales au maximum.");
  }
  assertRateSupersedes(null, next.from);
  if (next.through != null) {
    assertRateSupersedes(null, next.through);
    if (next.through < next.from) throw new HttpError(422, "RATE_PERIOD_INVALID", "Vérifiez les dates du tarif.");
  }
  const center = (await tx.query<{ devise: string; statut: string }>(
    `SELECT devise, statut FROM public.centres_frais WHERE id = $1 ${lock ? "FOR UPDATE" : ""}`,
    [next.centerId],
  )).rows[0];
  if (!center) throw new HttpError(404, channel === "reference" ? "COST_CENTER_NOT_FOUND" : "NOT_FOUND", "Centre de frais introuvable.");
  if (center.statut === "ARCHIVE") throw new HttpError(409, "COST_CENTER_ARCHIVED", "Réactivez ce centre avant de saisir un tarif.");
  const currency = center.devise.trim().toUpperCase();
  if (next.currency != null && next.currency !== currency) {
    throw new HttpError(409, "COST_CENTER_CURRENCY_CHANGED", "Vérifiez la devise du centre et actualisez le tarif.");
  }

  // New statement after the lock so a concurrent commit is visible even on the first rate.
  const latest = (await tx.query<Period>(
    `SELECT id::text, date_effet::text, date_fin::text FROM public.production_cost_center_rates
      WHERE cf_id = $1 ORDER BY date_effet DESC LIMIT 1 ${lock ? "FOR UPDATE" : ""}`,
    [next.centerId],
  )).rows[0];
  if (channel === "reference" && latest && next.from <= latest.date_effet) {
    throw new HttpError(409, "NON_MONOTONIC_HOURLY_RATE", "Choisissez une date postérieure à la dernière version de ce taux.");
  }
  if (latest) assertRateSupersedes(latest, next.from);
  if (latest?.date_fin && next.from <= latest.date_fin) {
    throw new HttpError(409, "RATE_PERIOD_OVERLAP", "Un tarif couvre déjà cette période. Choisissez une date après sa fin.");
  }
  return { currency, previousId: latest && latest.date_fin === null ? latest.id : null };
}

/** Inside the caller's transaction, including its audit or approval receipt. */
export async function appendCostCenterRateTx(
  tx: Query, next: Candidate & { source: string; comment?: string | null; actor: number },
  channel: "methodes" | "reference",
) {
  const { currency, previousId } = await inspectRateChange(tx, next, channel, true);
  // One open period (partial unique index). The predecessor must be closed before
  // inserting, but the immediate foreign key can only point to a row that exists.
  if (previousId) {
    const closed = await tx.query(
      `UPDATE public.production_cost_center_rates SET date_fin = $2::date - 1
        WHERE id = $1 AND date_fin IS NULL`,
      [previousId, next.from],
    );
    if (closed.rowCount !== 1) throw new HttpError(409, "RATE_CHANGED", "Le tarif a changé. Actualisez le centre de frais.");
  }
  const inserted = await tx.query<{id: string}>(
    `INSERT INTO public.production_cost_center_rates
       (cf_id,taux_horaire,devise,date_effet,date_fin,source,commentaire,created_by)
     VALUES ($1,$2,$3,$4::date,$5::date,$6,$7,$8) RETURNING id::text`,
    [next.centerId, next.amount, currency, next.from, next.through ?? null, next.source.trim(), next.comment ?? null, next.actor],
  );
  const id = inserted.rows[0].id;
  if (previousId) {
    const linked = await tx.query(
      `UPDATE public.production_cost_center_rates SET superseded_at = now(), superseded_by = $2
        WHERE id = $1 AND superseded_by IS NULL`,
      [previousId, id],
    );
    if (linked.rowCount !== 1) throw new HttpError(409, "RATE_CHANGED", "Vérifiez l’historique des tarifs de ce centre.");
  }
  return { id, previousId };
}
