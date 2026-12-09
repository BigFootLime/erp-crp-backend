import type { Notification } from "pg";
import pool from "../../config/database";
import { startDrainableRecurringTask } from "../runtime/drainable-recurring-task";
import { renderSupplierPurchaseOrderOfficialPdf } from "../../module/commande-fournisseur/services/commande-fournisseur-official-pdf";
import { renderDevisOfficialPdf } from "../../module/devis/services/devis-official-pdf";
import { renderCommandeArOfficialPdf } from "../../module/commande-client/services/commande-ar.service";
import { renderClientProfilePdf } from "../../module/client/services/client-profile-pdf";
import { renderProformaOfficialPdf } from "../../module/facturation/services/proforma-document";
import { renderCurrentTechnicalDocumentPdf } from "./current-technical-document-pdf";
import { renderInternalCreationSnapshotPdf } from "./internal-creation-snapshot-pdf";
import { renderShippedDeliveryOfficialPdf } from "../../module/livraisons/services/delivery-authoritative-document";
import { AUTHORITATIVE_PDF_QUEUE_CHANNEL, repoClaimAuthoritativePdfWork } from "./authoritative-document.repository";
import { AuthoritativePdfProducerRegistry, runClaimedAuthoritativePdfArchive } from "./authoritative-document.service";

function parseInterval(raw: string | undefined): number {
  const value = Number.parseInt(raw ?? "30000", 10);
  return Number.isSafeInteger(value) && value >= 5_000 && value <= 300_000 ? value : 30_000;
}

/** Explicit producer list prevents an arbitrary entity type from becoming renderable. */
export function createAuthoritativePdfProducerRegistry(): AuthoritativePdfProducerRegistry {
  const registry = new AuthoritativePdfProducerRegistry();
  registry.register("commande-fournisseur", "SUPPLIER_PURCHASE_ORDER", renderSupplierPurchaseOrderOfficialPdf);
  registry.register("devis", "CUSTOMER_QUOTE", renderDevisOfficialPdf);
  registry.register("commande-client", "CUSTOMER_ORDER_ACKNOWLEDGEMENT", renderCommandeArOfficialPdf);
  registry.register("client", "CLIENT_CREATION_SNAPSHOT", renderInternalCreationSnapshotPdf);
  registry.register("client", "CLIENT_PROFILE", renderClientProfilePdf);
  registry.register("proforma", "CUSTOMER_PROFORMA", renderProformaOfficialPdf);
  registry.register("fournisseur", "SUPPLIER_CREATION_SNAPSHOT", renderInternalCreationSnapshotPdf);
  registry.register("commande-client", "CUSTOMER_ORDER_CREATION_SNAPSHOT", renderInternalCreationSnapshotPdf);
  registry.register("ordre-fabrication", "OF_CREATION_SNAPSHOT", renderInternalCreationSnapshotPdf);
  registry.register("piece-technique", "TECHNICAL_PIECE_CREATION_SNAPSHOT", renderInternalCreationSnapshotPdf);
  registry.register("piece-technique-version", "TECHNICAL_SHEET", renderCurrentTechnicalDocumentPdf);
  registry.register("ordre-fabrication", "OF_TRAVELER", renderCurrentTechnicalDocumentPdf);
  registry.register("affaire", "AFFAIR_CREATION_SNAPSHOT", renderInternalCreationSnapshotPdf);
  registry.register("stock-article", "STOCK_ARTICLE_CREATION_SNAPSHOT", renderInternalCreationSnapshotPdf);
  registry.register("bon-livraison", "DELIVERY_NOTE_CREATION_SNAPSHOT", renderInternalCreationSnapshotPdf);
  registry.register("bon-livraison", "DELIVERY_NOTE_SHIPPED", renderShippedDeliveryOfficialPdf);
  return registry;
}

export async function runAuthoritativePdfArchiveWorkerOnce(
  registry: AuthoritativePdfProducerRegistry = createAuthoritativePdfProducerRegistry(),
  workerId = `pdf-worker:${process.pid}`
): Promise<number> {
  const client = await pool.connect();
  let items;
  try {
    await client.query("BEGIN");
    items = await repoClaimAuthoritativePdfWork(client, workerId, 8);
    await client.query("COMMIT");
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* connection released below */ }
    throw error;
  } finally { client.release(); }
  let completed = 0;
  let failed = 0;
  let commitUncertain = 0;
  for (const item of items) {
    try {
      await runClaimedAuthoritativePdfArchive(item, registry);
      completed += 1;
    } catch (error) {
      // `GED_COMMIT_UNCERTAIN` intentionally remains leased for reconcile /
      // stale-lease recovery. Every other item must still get its own chance.
      if (error instanceof Error && (error as { code?: string }).code === "GED_COMMIT_UNCERTAIN") commitUncertain += 1;
      else failed += 1;
    }
  }
  if (failed || commitUncertain) {
    // Aggregate-only operational signal: no archive id, path, source snapshot,
    // or renderer exception is emitted to application logs.
    console.error(JSON.stringify({
      type: "authoritative_pdf_archive_worker_item_failures",
      claimed: items.length,
      completed,
      failed,
      commit_uncertain: commitUncertain,
    }));
  }
  return items.length;
}

function createQueueListener(wake: () => void) {
  let closed = false;
  let connectionAttempt: Promise<void> | undefined;
  let disconnect: (() => void) | undefined;
  const onNotification = ({ channel }: Notification) => {
    if (channel === AUTHORITATIVE_PDF_QUEUE_CHANNEL) wake();
  };

  const ensureListening = () => {
    // Keep room for the archive transaction and the runtime leadership session.
    if (closed || connectionAttempt || disconnect || (pool.options.max ?? 10) < 4) return;
    connectionAttempt = pool.connect().then(async client => {
      if (closed) {
        client.release();
        return;
      }
      const release = () => {
        if (disconnect !== release) return;
        disconnect = undefined;
        client.removeListener("notification", onNotification);
        client.removeListener("error", release);
        client.removeListener("end", release);
        client.release(true); // A LISTEN session must never return to the idle pool.
      };
      disconnect = release;
      client.on("notification", onNotification);
      client.once("error", release);
      client.once("end", release);
      try {
        await client.query(`LISTEN ${AUTHORITATIVE_PDF_QUEUE_CHANNEL}`);
      } catch (error) {
        release();
        throw error;
      }
      if (disconnect === release) wake(); // Recheck the outbox after subscribing.
    }).catch(() => {
      console.error(JSON.stringify({ type: "authoritative_pdf_archive_listener_unavailable" }));
    }).finally(() => { connectionAttempt = undefined; });
  };
  return {
    ensureListening,
    stop: async () => {
      closed = true;
      disconnect?.();
      await connectionAttempt;
    },
  };
}

/** Notifications wake the FIFO; the periodic cycle still recovers missed signals and retries. */
export function startAuthoritativePdfArchiveMaintenance(options: Readonly<{ cycle?: () => Promise<void> }> = {}): () => Promise<void> {
  const interval = parseInterval(process.env.CERP_AUTHORITATIVE_PDF_ARCHIVE_INTERVAL_MS);
  if (options.cycle) return startDrainableRecurringTask(options.cycle, interval).stop;
  const registry = createAuthoritativePdfProducerRegistry();
  const workerId = `pdf-worker:${process.pid}`;
  const listener = createQueueListener(() => task.trigger());
  const task = startDrainableRecurringTask(async () => {
    listener.ensureListening();
    await runAuthoritativePdfArchiveWorkerOnce(registry, workerId);
  }, interval, {
    onError: (error) => console.error(JSON.stringify({
      type: "authoritative_pdf_archive_worker_failed", code: (error as { code?: string } | null)?.code ?? "UNKNOWN",
    })),
  });
  return async () => { await Promise.all([task.stop(), listener.stop()]); };
}
