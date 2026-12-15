import { readFileSync } from "node:fs";
import { repoPath } from "./helpers/repo-paths";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deliveryRemainderQuantitySql, remainingReservedQuantitySql } from "../module/livraisons/repository/delivery-quantity-projections.sql";

/**
 * Opt-in PostgreSQL integration coverage for the state-changing stock flow.
 *
 * It deliberately refuses any URL other than a loopback database named
 * `cerp_stock_delivery_integration`, and requires DATABASE_URL to be the
 * same value.  That makes the destructive schema reset below safe for the
 * disposable PostgreSQL container used by the targeted test command.
 *
 * Without CERP_INTEGRATION_DATABASE_URL this suite is skipped; the regular
 * unit suite remains database-free by design.
 */

type ReceiptRepository = typeof import("../module/production/repository/production-receipts.repository");
type DeliveryRepository = typeof import("../module/livraisons/repository/livraisons.repository");
type ShipmentRepository = typeof import("../module/livraisons/repository/livraisons-shipment.repository");
type CommandeRepository = typeof import("../module/commande-client/repository/commande-client.repository");
type QualityRepository = typeof import("../module/qualite/repository/qualite.repository");
type StockRepository = typeof import("../module/stock/repository/stock.repository");

const integrationDatabaseUrl = process.env.CERP_INTEGRATION_DATABASE_URL;
const describePg = integrationDatabaseUrl ? describe : describe.skip;

const ids = {
  article: "10000000-0000-4000-8000-000000000001",
  pieceTechnique: "10000000-0000-4000-8000-000000000002",
  location: "10000000-0000-4000-8000-000000000003",
  warehouse: "10000000-0000-4000-8000-000000000004",
  unit: "10000000-0000-4000-8000-000000000005",
  magasin: "10000000-0000-4000-8000-000000000006",
  client: "10000000-0000-4000-8000-000000000007",
  stockLevel: "10000000-0000-4000-8000-000000000008",
  lot: "10000000-0000-4000-8000-000000000009",
  stockBatch: "10000000-0000-4000-8000-000000000010",
  reservation: "10000000-0000-4000-8000-000000000011",
  deliveryAddress: "10000000-0000-4000-8000-000000000012",
  otherClient: "10000000-0000-4000-8000-000000000013",
  otherDeliveryAddress: "10000000-0000-4000-8000-000000000014",
  secondReservation: "10000000-0000-4000-8000-000000000015",
  secondLot: "10000000-0000-4000-8000-000000000016",
  secondStockBatch: "10000000-0000-4000-8000-000000000017",
} as const;

let harnessPool: Pool | null = null;
let applicationPool: Pool | null = null;
let receiptRepository: ReceiptRepository;
let deliveryRepository: DeliveryRepository;
let shipmentRepository: ShipmentRepository;
let commandeRepository: CommandeRepository;
let qualityRepository: QualityRepository;
let stockRepository: StockRepository;
let recoveryRepository: typeof import("../module/livraisons/repository/delivery-stock-recovery.repository");

function requireSafeIntegrationDatabase() {
  if (!integrationDatabaseUrl) throw new Error("CERP_INTEGRATION_DATABASE_URL is required for this suite");
  if (process.env.DATABASE_URL !== integrationDatabaseUrl) {
    throw new Error("DATABASE_URL must exactly match CERP_INTEGRATION_DATABASE_URL for this isolated suite");
  }

  const url = new URL(integrationDatabaseUrl);
  if (!(["127.0.0.1", "localhost"] as string[]).includes(url.hostname)) {
    throw new Error("The stock/delivery integration suite only accepts a loopback PostgreSQL host");
  }
  if (url.pathname !== "/cerp_stock_delivery_integration") {
    throw new Error("The stock/delivery integration suite only accepts database cerp_stock_delivery_integration");
  }
}

async function installMinimalSchema(db: Pool) {
  // The repositories use public-qualified tables.  This is an empty,
  // disposable database guarded by requireSafeIntegrationDatabase(), not an
  // application migration runner.  The schema keeps only the concrete SQL
  // dependencies of the three commands under test.
  await db.query(`
    DROP SCHEMA public CASCADE;
    CREATE SCHEMA public;
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE EXTENSION IF NOT EXISTS citext;

    CREATE TYPE public.movement_type AS ENUM (
      'IN', 'OUT', 'RESERVE', 'UNRESERVE', 'DEPRECIATE', 'SCRAP', 'ADJUST', 'ADJUSTMENT', 'TRANSFER'
    );
    CREATE TYPE public.quality_nc_severity AS ENUM ('MINOR', 'MAJOR', 'CRITICAL');
    CREATE TYPE public.quality_nc_status AS ENUM ('OPEN', 'ANALYSIS', 'ACTION_PLAN', 'CLOSED');
    CREATE TYPE public.quality_entity_type AS ENUM ('NON_CONFORMITY', 'QUALITY_CONTROL', 'QUALITY_ACTION');

    CREATE SEQUENCE public.stock_movement_no_seq START WITH 1;
    CREATE SEQUENCE public.bon_livraison_no_seq START WITH 1;

    CREATE TABLE public.issued_code_counters (
      code_key TEXT PRIMARY KEY,
      value BIGINT NOT NULL
    );
    CREATE OR REPLACE FUNCTION public.fn_next_issued_code_value(p_key TEXT)
    RETURNS BIGINT
    LANGUAGE plpgsql
    AS $function$
    DECLARE next_value BIGINT;
    BEGIN
      INSERT INTO public.issued_code_counters (code_key, value)
      VALUES (p_key, 1)
      ON CONFLICT (code_key) DO UPDATE SET value = public.issued_code_counters.value + 1
      RETURNING value INTO next_value;
      RETURN next_value;
    END;
    $function$;

    CREATE TABLE public.units (
      id UUID PRIMARY KEY,
      code CITEXT NOT NULL UNIQUE,
      label TEXT NULL
    );
    CREATE TABLE public.articles (
      id UUID PRIMARY KEY,
      piece_technique_id UUID NULL,
      code TEXT NULL,
      article_type TEXT NULL,
      article_category TEXT NOT NULL DEFAULT 'fabrique',
      is_active BOOLEAN NOT NULL DEFAULT true,
      unite TEXT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE public.locations (
      id UUID PRIMARY KEY,
      warehouse_id UUID NOT NULL
    );
    CREATE TABLE public.magasins (
      id UUID PRIMARY KEY,
      code TEXT NULL,
      code_magasin TEXT NULL,
      name TEXT NULL,
      libelle TEXT NULL,
      is_active BOOLEAN NOT NULL DEFAULT true
    );
    CREATE TABLE public.emplacements (
      id BIGINT PRIMARY KEY,
      magasin_id UUID NOT NULL,
      location_id UUID NOT NULL,
      code TEXT NOT NULL,
      name TEXT NULL,
      is_active BOOLEAN NOT NULL DEFAULT true
    );
    CREATE TABLE public.lots (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      article_id UUID NOT NULL,
      lot_code TEXT NOT NULL,
      lot_status TEXT NULL DEFAULT 'LIBERE',
      source_scope TEXT NULL DEFAULT 'NEW',
      received_at DATE NULL,
      manufactured_at DATE NULL,
      mp_reference TEXT NULL,
      tr_reference TEXT NULL,
      notes TEXT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_by INTEGER NULL,
      updated_by INTEGER NULL,
      UNIQUE (article_id, lot_code)
    );
    CREATE TABLE public.stock_levels (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      article_id UUID NOT NULL,
      unit_id UUID NOT NULL,
      warehouse_id UUID NOT NULL,
      location_id UUID NOT NULL,
      managed_in_stock BOOLEAN NOT NULL DEFAULT true,
      qty_total NUMERIC(18,3) NOT NULL DEFAULT 0,
      qty_reserved NUMERIC(18,3) NOT NULL DEFAULT 0,
      qty_depreciated NUMERIC(18,3) NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_by INTEGER NULL,
      updated_by INTEGER NULL,
      UNIQUE (article_id, location_id)
    );
    CREATE TABLE public.stock_batches (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      stock_level_id UUID NOT NULL,
      batch_code TEXT NOT NULL,
      qty_total NUMERIC(18,3) NOT NULL DEFAULT 0,
      qty_reserved NUMERIC(18,3) NOT NULL DEFAULT 0,
      qty_depreciated NUMERIC(18,3) NOT NULL DEFAULT 0,
      UNIQUE (stock_level_id, batch_code)
    );
    CREATE TABLE public.stock_movements (
      doc_type TEXT NULL,
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      reversal_of_id uuid,
      movement_no TEXT NOT NULL,
      movement_type public.movement_type NOT NULL,
      status TEXT NOT NULL,
      article_id UUID NOT NULL,
      stock_level_id UUID NOT NULL,
      stock_batch_id UUID NULL,
      qty NUMERIC(18,3) NOT NULL,
      currency TEXT NULL,
      effective_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      source_document_type TEXT NULL,
      source_document_id TEXT NULL,
      reason_code TEXT NULL,
      notes TEXT NULL,
      idempotency_key TEXT NULL,
      correlation_id UUID NULL,
      user_id INTEGER NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      posted_at TIMESTAMPTZ NULL,
      posted_by INTEGER NULL,
      created_by INTEGER NULL,
      updated_by INTEGER NULL
    );
    CREATE TABLE public.stock_movement_lines (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      movement_id UUID NOT NULL,
      line_no INTEGER NOT NULL,
      article_id UUID NOT NULL,
      lot_id UUID NULL,
      qty NUMERIC(18,3) NOT NULL,
      unite TEXT NULL,
      src_magasin_id UUID NULL,
      src_emplacement_id BIGINT NULL,
      dst_magasin_id UUID NULL,
      dst_emplacement_id BIGINT NULL,
      unit_cost NUMERIC NULL,
      currency TEXT NULL,
      direction TEXT NULL,
      note TEXT NULL,
      created_by INTEGER NULL,
      updated_by INTEGER NULL,
      UNIQUE (movement_id, line_no)
    );
    CREATE TABLE public.stock_movement_event_log (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      stock_movement_id UUID NOT NULL,
      event_type TEXT NOT NULL,
      old_values JSONB NULL,
      new_values JSONB NULL,
      user_id INTEGER NULL,
      correlation_id UUID NULL,
      created_by INTEGER NULL,
      updated_by INTEGER NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE OR REPLACE FUNCTION public.fn_apply_stock_movement()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        IF NEW.status IS DISTINCT FROM 'POSTED' THEN RETURN NEW; END IF;
      ELSIF TG_OP = 'UPDATE' THEN
        IF NEW.status IS DISTINCT FROM 'POSTED' OR OLD.status = 'POSTED' THEN RETURN NEW; END IF;
      END IF;

      IF NEW.movement_type = 'IN' THEN
        UPDATE public.stock_levels SET qty_total = qty_total + NEW.qty, updated_at = now() WHERE id = NEW.stock_level_id;
        IF NEW.stock_batch_id IS NOT NULL THEN
          UPDATE public.stock_batches SET qty_total = qty_total + NEW.qty WHERE id = NEW.stock_batch_id;
        END IF;
      ELSIF NEW.movement_type = 'OUT' THEN
        UPDATE public.stock_levels SET qty_total = qty_total - NEW.qty, updated_at = now() WHERE id = NEW.stock_level_id;
        IF NEW.stock_batch_id IS NOT NULL THEN
          UPDATE public.stock_batches SET qty_total = qty_total - NEW.qty WHERE id = NEW.stock_batch_id;
        END IF;
      END IF;
      RETURN NEW;
    END;
    $function$;
    CREATE TRIGGER trg_apply_stock_movement
    AFTER INSERT OR UPDATE OF status ON public.stock_movements
    FOR EACH ROW EXECUTE FUNCTION public.fn_apply_stock_movement();

    CREATE TABLE public.clients (
      client_id UUID PRIMARY KEY,
      company_name TEXT NOT NULL,
      delivery_address_id UUID NULL
    );
    CREATE TABLE public.commande_client (
      id BIGINT PRIMARY KEY,
      numero TEXT NOT NULL,
      client_id UUID NOT NULL,
      destinataire_id UUID NULL,
      order_type TEXT NOT NULL DEFAULT 'FERME',
      internal_order_purpose TEXT NULL,
      ar_sent_at TIMESTAMPTZ NOT NULL DEFAULT '2026-08-01 12:00Z'
    );
    CREATE TABLE public.client_contract_calls (commande_id BIGINT, contract_id UUID);
    CREATE TABLE public.client_contract_legacy_orders (commande_id BIGINT, contract_id UUID);
    CREATE TABLE public.commande_ligne (
      id BIGINT PRIMARY KEY,
      commande_id BIGINT NOT NULL DEFAULT 42,
      designation TEXT NOT NULL,
      code_piece TEXT NULL,
      unite TEXT NULL,
      delai_client DATE NULL, delai_interne DATE NULL
    );
    CREATE TABLE public.commande_ligne_affaire_allocation (
      id BIGINT PRIMARY KEY,
      commande_id BIGINT NOT NULL,
      commande_ligne_id BIGINT NOT NULL,
      livraison_affaire_id BIGINT NOT NULL,
      article_ref_id UUID NOT NULL,
      qty_ordered NUMERIC(18,3) NOT NULL,
      qty_reserved NUMERIC(18,3) NOT NULL DEFAULT 0,
      qty_delivered NUMERIC(18,3) NOT NULL DEFAULT 0,
      qty_remaining NUMERIC(18,3) NOT NULL DEFAULT 0,
      qty_from_stock NUMERIC(18,3) NOT NULL DEFAULT 0,
      qty_produced NUMERIC(18,3) NOT NULL DEFAULT 0,
      qty_stocked NUMERIC(18,3) NOT NULL DEFAULT 0,
      delivery_status TEXT NOT NULL DEFAULT 'A_PREPARER',
      allocation_version INTEGER NOT NULL DEFAULT 1,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE public.stock_reservations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      article_id UUID NOT NULL,
      location_id UUID NOT NULL,
      qty_reserved NUMERIC(18,3) NOT NULL,
      qty_consumed NUMERIC(18,3) NOT NULL DEFAULT 0,
      qty_prepared NUMERIC(18,3) NOT NULL DEFAULT 0,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      status TEXT NOT NULL,
      commande_ligne_affaire_allocation_id BIGINT NULL,
      livraison_affaire_id BIGINT NULL,
      commande_ligne_id BIGINT NULL,
      bon_livraison_ligne_id UUID NULL,
      affaire_id BIGINT NULL,
      reason TEXT NULL,
      correlation_id UUID NULL,
      lot_id UUID NULL,
      stock_level_id UUID NULL,
      stock_batch_id UUID NULL,
      of_id BIGINT NULL,
      source_scope TEXT NULL DEFAULT 'NEW',
      version INTEGER NOT NULL DEFAULT 1,
      consumed_at TIMESTAMPTZ NULL,
      consumed_by INTEGER NULL,
      consumed_stock_movement_id UUID NULL,
      released_at TIMESTAMPTZ NULL,
      release_reason TEXT NULL,
      idempotency_key TEXT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_by INTEGER NULL,
      updated_by INTEGER NULL,
      CHECK (qty_consumed >= 0 AND qty_prepared >= 0 AND qty_consumed + qty_prepared <= qty_reserved)
    );
    CREATE UNIQUE INDEX stock_reservation_active_allocation_batch_uniq
      ON public.stock_reservations (commande_ligne_affaire_allocation_id, stock_batch_id)
      WHERE status = 'ACTIVE' AND commande_ligne_affaire_allocation_id IS NOT NULL AND stock_batch_id IS NOT NULL;
    CREATE TABLE public.stock_reservation_verifications (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      reservation_id UUID NOT NULL,
      verified_qty NUMERIC(18,3) NOT NULL,
      scanned_lot_code TEXT NOT NULL,
      snapshot JSONB NOT NULL,
      verified_by INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE public.stock_reservation_corrections (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      reservation_id UUID NOT NULL,
      actor_user_id INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      reason TEXT NOT NULL,
      old_snapshot JSONB NOT NULL,
      new_snapshot JSONB NOT NULL,
      stock_movement_id UUID NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE public.ordres_fabrication (
      id BIGINT PRIMARY KEY,
      numero TEXT NOT NULL,
      piece_technique_id UUID NOT NULL,
      article_id UUID NULL,
      commande_id BIGINT NULL,
      commande_ligne_id BIGINT NULL,
      affaire_id BIGINT NULL,
      piece_technique_version_id UUID NULL,
      statut TEXT NOT NULL DEFAULT 'EN_COURS',
      technical_snapshot jsonb,
      quantite_lancee NUMERIC(18,3) NOT NULL DEFAULT 0,
      quantite_bonne NUMERIC(18,3) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_by INTEGER NULL
    );
    CREATE TABLE public.of_output_lots (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      of_id BIGINT NOT NULL,
      lot_id UUID NOT NULL,
      qty_ok NUMERIC(18,3) NOT NULL DEFAULT 0,
      qty_scrap NUMERIC(18,3) NOT NULL DEFAULT 0,
      qty_rework NUMERIC(18,3) NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_by INTEGER NULL,
      updated_by INTEGER NULL,
      UNIQUE (of_id, lot_id)
    );
    CREATE TABLE public.of_receipts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      of_id BIGINT NOT NULL,
      actor_user_id INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      expected_of_updated_at TIMESTAMPTZ NOT NULL,
      request_payload JSONB NOT NULL,
      result_payload JSONB NULL,
      lot_id UUID NULL,
      stock_movement_id UUID NULL,
      reservation_id UUID NULL,
      qty_ok NUMERIC(18,3) NOT NULL,
      qty_scrap NUMERIC(18,3) NOT NULL DEFAULT 0,
      qty_rework NUMERIC(18,3) NOT NULL DEFAULT 0,
      quality_status TEXT NOT NULL DEFAULT 'LIBERE',
      quality_reason TEXT NULL,
      location_id UUID NULL,
      stock_level_id UUID NULL,
      stock_batch_id UUID NULL,
      non_conformity_id UUID NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (actor_user_id, idempotency_key)
    );

    CREATE TABLE public.bon_livraison (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      numero TEXT NOT NULL,
      client_id UUID NOT NULL,
      commande_id BIGINT NULL,
      affaire_id BIGINT NULL,
      adresse_livraison_id UUID NULL,
      statut TEXT NOT NULL,
      date_creation DATE NOT NULL DEFAULT CURRENT_DATE,
      date_expedition DATE NULL,
      commentaire_interne TEXT NULL,
      intercompany_request_id UUID NULL,
      intercompany_destination_snapshot JSONB NULL,
      shipping_version INTEGER NOT NULL DEFAULT 1,
      row_version INTEGER NOT NULL DEFAULT 1,
      shipping_preview_hash TEXT NULL,
      shipped_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_by INTEGER NULL,
      updated_by INTEGER NULL
    );
    CREATE TABLE public.bon_livraison_ligne (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      bon_livraison_id UUID NOT NULL,
      ordre INTEGER NOT NULL,
      designation TEXT NOT NULL,
      code_piece TEXT NULL,
      quantite NUMERIC(18,3) NOT NULL,
      unite TEXT NULL,
      commande_ligne_id BIGINT NULL,
      delai_client TEXT NULL,
      created_by INTEGER NULL,
      updated_by INTEGER NULL
    );
    CREATE TABLE public.bon_livraison_ligne_allocations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      bon_livraison_ligne_id UUID NOT NULL,
      article_id UUID NOT NULL,
      lot_id UUID NULL,
      quantite NUMERIC(18,3) NOT NULL,
      unite TEXT NULL,
      reservation_id UUID NULL,
      magasin_id UUID NULL,
      emplacement_id BIGINT NULL,
      location_id UUID NULL,
      stock_level_id UUID NULL,
      stock_batch_id UUID NULL,
      commande_ligne_affaire_allocation_id BIGINT NULL,
      verified_at TIMESTAMPTZ NULL,
      verified_by INTEGER NULL,
      verification_snapshot JSONB NULL,
      qty_consumed NUMERIC(18,3) NOT NULL DEFAULT 0,
      stock_movement_line_id UUID NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_by INTEGER NULL,
      updated_by INTEGER NULL,
      CHECK (qty_consumed >= 0 AND qty_consumed <= quantite)
    );
    CREATE TABLE public.bon_livraison_event_log (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      bon_livraison_id UUID NOT NULL,
      event_type TEXT NOT NULL,
      old_values JSONB NULL,
      new_values JSONB NULL,
      user_id INTEGER NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE public.bon_livraison_pack_versions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      bon_livraison_id UUID NOT NULL,
      version INTEGER NOT NULL,
      status TEXT NOT NULL,
      checksum_sha256 TEXT NULL,
      quality_release_state TEXT NULL,
      quality_release_preview_sha256 TEXT NULL,
      quality_policy_sha256 TEXT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE public.bon_livraison_prepare_receipts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      actor_user_id INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      bon_livraison_id UUID NULL,
      result_payload JSONB NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (actor_user_id, idempotency_key)
    );
    CREATE TABLE public.bon_livraison_ship_receipts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      bon_livraison_id UUID NOT NULL,
      actor_user_id INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      expected_shipping_version INTEGER NOT NULL,
      preview_hash TEXT NOT NULL,
      result_payload JSONB NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (actor_user_id, idempotency_key)
    );
    CREATE TABLE public.bon_livraison_command_receipts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      actor_user_id INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      command_type TEXT NOT NULL,
      bon_livraison_id UUID NOT NULL,
      request_payload JSONB NOT NULL,
      result_payload JSONB NOT NULL,
      correlation_id UUID NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (actor_user_id, idempotency_key)
    );
    CREATE TABLE public.delivery_promise_roots (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), line_id bigint, allocation_id BIGINT NOT NULL UNIQUE);
    CREATE TABLE public.delivery_promise_parts (id UUID PRIMARY KEY DEFAULT gen_random_uuid(),root_id UUID NOT NULL,quantity NUMERIC NOT NULL,due_date DATE NOT NULL,retired_at TIMESTAMPTZ,created_at TIMESTAMPTZ DEFAULT now());
    CREATE TABLE public.delivery_promise_shipments (id UUID PRIMARY KEY DEFAULT gen_random_uuid(),part_id UUID NOT NULL,bl_allocation_id UUID NOT NULL,quantity NUMERIC NOT NULL,due_date_at_shipment DATE NOT NULL,UNIQUE(part_id,bl_allocation_id));
    ALTER TABLE public.lots ADD COLUMN origin_stock_scope TEXT NULL, ADD COLUMN stock_scope TEXT NULL;
    ALTER TABLE public.magasins ADD COLUMN stock_scope TEXT NULL;
    CREATE VIEW public.v_bon_livraison_reliquats_226 AS
      SELECT commande_ligne_id,sum(qty_ordered) AS quantite_commandee,sum(qty_delivered) AS quantite_expediee,
        sum(qty_ordered-qty_delivered) AS quantite_restante
      FROM public.commande_ligne_affaire_allocation GROUP BY commande_ligne_id;
    CREATE TABLE public.delivery_outbox (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      event_type TEXT NOT NULL,
      aggregate_id UUID NOT NULL,
      payload JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      published_at TIMESTAMPTZ NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      UNIQUE (event_type, aggregate_id)
    );
    CREATE TABLE public.quality_delivery_release_policy (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text, version int, status text, rules jsonb,
      rules_sha256 text, signature_reference text, signed_by int, signed_at timestamptz, valid_from timestamptz,
      activated_at timestamptz, activated_by int, submitted_at timestamptz, revoked_at timestamptz, superseded_at timestamptz,
      valid_to timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE public.factureur (
      biller_id text PRIMARY KEY, biller_name text, house_number text, street text, postal_code text, city text,
      country text, phone text, email text, default_bank_name text, default_iban text, default_bic text
    );
    CREATE TABLE public.authoritative_pdf_archives (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), entity_type text, entity_id text, document_kind text,
      document_version int, render_version text, idempotency_key text UNIQUE NOT NULL, title text, original_name text,
      source_snapshot jsonb, source_revision text, snapshot_sha256 text, pdf_sha256 text, pdf_size_bytes bigint,
      ged_document_id uuid, ged_version_id uuid, archived_at timestamptz, created_at timestamptz DEFAULT now(),
      created_by int, exact_pdf_bytes bytea, exact_pdf_sha256 text, exact_pdf_size_bytes bigint
    );
    CREATE TABLE public.authoritative_pdf_archive_outbox (archive_id uuid PRIMARY KEY, event_key text UNIQUE);
    CREATE TABLE public.erp_audit_logs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      action TEXT NOT NULL,
      page_key TEXT NULL,
      entity_type TEXT NULL,
      entity_id TEXT NULL,
      path TEXT NULL,
      client_session_id UUID NULL,
      ip TEXT NULL,
      user_agent TEXT NULL,
      device_type TEXT NULL,
      os TEXT NULL,
      browser TEXT NULL,
      details JSONB NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE public.realtime_stream_enqueue_state (
      stream_id TEXT PRIMARY KEY,
      next_ordinal BIGINT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE public.erp_outbox_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      event_key TEXT NOT NULL UNIQUE,
      aggregate_type TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload JSONB NOT NULL,
      correlation_id UUID NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      realtime_stream_id TEXT NULL,
      realtime_stream_ordinal BIGINT NULL
    );
  `);
  const deliveryPatch = readFileSync(repoPath("db/patches/20260724_expedition_deliveries_226.sql"), "utf8");
  const versionTrigger = deliveryPatch.match(/CREATE OR REPLACE FUNCTION public\.fn_bump_bon_livraison_version_226\(\)[\s\S]*?FOR EACH ROW EXECUTE FUNCTION public\.fn_bump_bon_livraison_version_226\(\);/);
  if (!versionTrigger) throw new Error("Canonical delivery version trigger was not found");
  await db.query(versionTrigger[0]);
}

async function clearScenario(db: Pool) {
  await db.query(`
    TRUNCATE TABLE
      public.delivery_promise_departure_events,
      public.delivery_promise_shipments,
      public.delivery_promise_parts,
      public.delivery_promise_roots,
      public.client_contract_calls,
      public.client_contract_legacy_orders,
      public.authoritative_pdf_archive_outbox,
      public.authoritative_pdf_archives,
      public.erp_outbox_events,
      public.realtime_stream_enqueue_state,
      public.erp_audit_logs,
      public.delivery_outbox,
      public.bon_livraison_command_receipts,
      public.bon_livraison_ship_receipts,
      public.bon_livraison_prepare_receipts,
      public.bon_livraison_pack_versions,
      public.bon_livraison_event_log,
      public.bon_livraison_ligne_allocations,
      public.bon_livraison_ligne,
      public.bon_livraison,
      public.production_receipt_lane_assignments,
      public.production_receipt_lane_intents,
      public.of_receipts,
      public.of_output_lots,
      public.ordres_fabrication,
      public.stock_reservation_corrections,
      public.stock_reservation_verifications,
      public.stock_reservations,
      public.commande_ligne_affaire_allocation,
      public.commande_ligne,
      public.commande_client,
      public.affaire,
      public.clients,
      public.stock_movement_event_log,
      public.stock_movement_lines,
      public.stock_movements,
      public.stock_batches,
      public.stock_levels,
      public.stock_lot_trace_references,
      public.lots,
      public.emplacements,
      public.magasins,
      public.locations,
      public.articles,
      public.units,
      public.issued_code_counters
    RESTART IDENTITY;
    ALTER SEQUENCE public.stock_movement_no_seq RESTART WITH 1;
    ALTER SEQUENCE public.bon_livraison_no_seq RESTART WITH 1;
  `);
}

async function seedCommonLocation(db: Pool) {
  await db.query(`INSERT INTO public.units (id, code, label) VALUES ($1::uuid, 'u', 'Unité')`, [ids.unit]);
  await db.query(`INSERT INTO public.locations (id, warehouse_id) VALUES ($1::uuid, $2::uuid)`, [ids.location, ids.warehouse]);
  await db.query(
    `INSERT INTO public.magasins (id, code, name, is_active) VALUES ($1::uuid, 'MAIN', 'Magasin principal', true)`,
    [ids.magasin]
  );
  await db.query(
    `INSERT INTO public.emplacements (id, magasin_id, location_id, code, name, is_active)
     VALUES (1, $1::uuid, $2::uuid, 'A-01', 'Emplacement test', true)`,
    [ids.magasin, ids.location]
  );
}

async function seedReceiptScenario(db: Pool): Promise<{ expectedOfUpdatedAt: string }> {
  await seedCommonLocation(db);
  await db.query(`INSERT INTO public.pieces_techniques (id, client_id, code_piece) VALUES ($1::uuid, NULL, 'PT-INT')`, [ids.pieceTechnique]);
  await db.query(
    `INSERT INTO public.articles (id, piece_technique_id, code, article_type, is_active, unite)
     VALUES ($1::uuid, $2::uuid, 'PT-INT', 'PIECE_TECHNIQUE', true, 'u')`,
    [ids.article, ids.pieceTechnique]
  );
  await db.query(`INSERT INTO public.affaire (id, reference) VALUES (700, 'AFF-INT')`);
  await db.query(`INSERT INTO public.commande_client (id, numero, client_id) VALUES (42, 'CMD-INT', $1::uuid)`, [ids.client]);
  await db.query(
    `INSERT INTO public.commande_ligne (id, commande_id, designation, code_piece, unite, quantite, article_id)
     VALUES (43, 42, 'Pièce intégration', 'PT-INT', 'u', 10, $1::uuid)`,
    [ids.article]
  );
  await db.query(
    `INSERT INTO public.commande_ligne_affaire_allocation (
       id, commande_id, commande_ligne_id, livraison_affaire_id, article_ref_id,
       qty_ordered, qty_reserved, qty_delivered, qty_remaining
     ) VALUES (900, 42, 43, 700, $1::uuid, 10, 0, 0, 10)`,
    [ids.article]
  );
  await db.query(
    `INSERT INTO public.ordres_fabrication (
       id, numero, piece_technique_id, article_id, commande_id, commande_ligne_id, affaire_id, quantite_lancee, quantite_bonne
     ) VALUES (101, 'OF-INT-101', $1::uuid, $2::uuid, 42, 43, 700, 12, 12)`,
    [ids.pieceTechnique, ids.article]
  );
  const of = await db.query<{ updated_at: string }>(
    `SELECT updated_at::text AS updated_at FROM public.ordres_fabrication WHERE id = 101`
  );
  const expectedOfUpdatedAt = of.rows[0]?.updated_at;
  if (!expectedOfUpdatedAt) throw new Error("Missing seeded OF timestamp");
  return { expectedOfUpdatedAt };
}

async function seedDeliveryScenario(db: Pool) {
  await seedCommonLocation(db);
  await db.query(
    `INSERT INTO public.articles (id, piece_technique_id, article_type, is_active, unite)
     VALUES ($1::uuid, $2::uuid, 'PIECE_TECHNIQUE', true, 'u')`,
    [ids.article, ids.pieceTechnique]
  );
  await db.query(
    `INSERT INTO public.clients (client_id, company_name, delivery_address_id)
     VALUES ($1::uuid, 'Client intégration', $2::uuid), ($3::uuid, 'Autre client', $4::uuid)`,
    [ids.client, ids.deliveryAddress, ids.otherClient, ids.otherDeliveryAddress]
  );
  await db.query(
    `INSERT INTO public.commande_client (id, numero, client_id, destinataire_id)
     VALUES (42, 'CMD-INT-0042', $1::uuid, $2::uuid)`,
    [ids.client, ids.deliveryAddress]
  );
  await db.query(
    `INSERT INTO public.commande_ligne (id, designation, code_piece, unite, delai_client)
     VALUES (43, 'Pièce intégration', 'PT-INT', 'u', '2026-09-01')`
  );
  await db.query(`INSERT INTO public.affaire (id, reference) VALUES (700, 'AFF-INT')`);
  await db.query(
    `INSERT INTO public.commande_ligne_affaire_allocation (
       id, commande_id, commande_ligne_id, livraison_affaire_id, article_ref_id,
       qty_ordered, qty_reserved, qty_delivered, qty_remaining, delivery_status
     ) VALUES (900, 42, 43, 700, $1::uuid, 10, 10, 0, 10, 'A_PREPARER')`,
    [ids.article]
  );
  await db.query(
    `INSERT INTO public.lots (id, article_id, lot_code, lot_status, source_scope)
     VALUES ($1::uuid, $2::uuid, 'LOT-INT-001', 'LIBERE', 'NEW')`,
    [ids.lot, ids.article]
  );
  await db.query(
    `INSERT INTO public.stock_levels (
       id, article_id, unit_id, warehouse_id, location_id, qty_total, qty_reserved, created_by, updated_by
     ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 10, 10, 7, 7)`,
    [ids.stockLevel, ids.article, ids.unit, ids.warehouse, ids.location]
  );
  await db.query(
    `INSERT INTO public.stock_batches (id, stock_level_id, batch_code, qty_total, qty_reserved)
     VALUES ($1::uuid, $2::uuid, 'LOT-INT-001', 10, 10)`,
    [ids.stockBatch, ids.stockLevel]
  );
  await db.query(
    `INSERT INTO public.stock_reservations (
       id, article_id, location_id, qty_reserved, source_type, source_id, status,
       commande_ligne_affaire_allocation_id, livraison_affaire_id, lot_id,
       stock_level_id, stock_batch_id, source_scope, created_by, updated_by
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, 10, 'COMMANDE_LIGNE', '43', 'ACTIVE',
       900, 700, $4::uuid, $5::uuid, $6::uuid, 'NEW', 7, 7
     )`,
    [ids.reservation, ids.article, ids.location, ids.lot, ids.stockLevel, ids.stockBatch]
  );
}

async function seedAdditionalDeliveryReservation(
  db: Pool,
  params: { clientId?: string; deliveryAddressId?: string | null } = {}
) {
  const clientId = params.clientId ?? ids.client;
  const deliveryAddressId = params.deliveryAddressId === undefined ? ids.deliveryAddress : params.deliveryAddressId;
  await db.query(
    `INSERT INTO public.commande_client (id, numero, client_id, destinataire_id)
     VALUES (44, 'CMD-INT-0044', $1::uuid, $2::uuid)`,
    [clientId, deliveryAddressId]
  );
  await db.query(
    `INSERT INTO public.commande_ligne (id, designation, code_piece, unite, delai_client)
     VALUES (45, 'Seconde pièce intégration', 'PT-INT-2', 'u', '2026-09-02')`
  );
  await db.query(`UPDATE public.commande_ligne SET commande_id = 44 WHERE id = 45`);
  await db.query(`INSERT INTO public.affaire (id, reference) VALUES (701, 'AFF-INT-2')`);
  await db.query(
    `INSERT INTO public.commande_ligne_affaire_allocation (
       id, commande_id, commande_ligne_id, livraison_affaire_id, article_ref_id,
       qty_ordered, qty_reserved, qty_delivered, qty_remaining, delivery_status
     ) VALUES (901, 44, 45, 701, $1::uuid, 4, 4, 0, 4, 'A_PREPARER')`,
    [ids.article]
  );
  await db.query(
    `INSERT INTO public.stock_reservations (
       id, article_id, location_id, qty_reserved, source_type, source_id, status,
       commande_ligne_affaire_allocation_id, livraison_affaire_id, lot_id,
       stock_level_id, stock_batch_id, source_scope, created_by, updated_by
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, 4, 'COMMANDE_LIGNE', '45', 'ACTIVE',
       901, 701, $4::uuid, $5::uuid, $6::uuid, 'NEW', 7, 7
     )`,
    [ids.secondReservation, ids.article, ids.location, ids.lot, ids.stockLevel, ids.stockBatch]
  );
}

// A verification covers the precise set and quantity of the next departure.
async function scanDeparture(qty: number, reservation: string = ids.reservation, secondQty?: number) {
  return deliveryRepository.repoVerifyPreparationLot({
    reservation_id: reservation, qty, scanned_lot_code: "LOT-INT-001",
    also_verify: secondQty ? [{ reservation_id: ids.secondReservation, qty: secondQty }] : undefined,
  }, 7);
}


function countValue(row: { count: string } | undefined): number {
  return Number(row?.count ?? 0);
}


async function applyPartialDeliveryScope(db: Pool) {
  await db.query(readFileSync(repoPath("db/patches/support/20261010_partial_delivery_reservation_scope_1124.preflight.sql"), "utf8"));
  await db.query(readFileSync(repoPath("db/patches/20261010_partial_delivery_reservation_scope_1124.sql"), "utf8"));
  await db.query(readFileSync(repoPath("db/patches/support/20261010_partial_delivery_reservation_scope_1124.verify.sql"), "utf8"));
}

async function releaseFixtureReceipt(db: Pool, qty: number) {
  // NEW stock has its own production receipt, inspection and matching release.
  await db.query("UPDATE public.stock_batches SET lot_id=$1 WHERE id=$2", [ids.lot, ids.stockBatch]);
  await db.query(
    `INSERT INTO public.of_receipts (
       of_id, actor_user_id, idempotency_key, request_hash, expected_of_updated_at, request_payload,
       lot_id, qty_ok, stock_level_id, stock_batch_id
     ) VALUES (101,7,'pg-receipt','pg-approved',now(),'{"lot_mode":"NEW","receipt_inspection":"CONFORME"}',$1,$2,$3,$4)`,
    [ids.lot, qty, ids.stockLevel, ids.stockBatch],
  );
  await db.query(
    `WITH inspected AS (
       INSERT INTO public.quality_control (
         lot_id, of_id, article_id, source_type, source_id, trigger_type, status, verdict, validation_date, qty_released
       ) VALUES ($1::uuid,101,$2,'LOT',$1::uuid::text,'RECEPTION','VALIDATED','CONFORME',now(),$3)
       RETURNING id, source_id, qty_released, unite
     ) INSERT INTO public.quality_release_decision (
       id, quality_control_id, object_type, object_id, idempotency_key, preview_sha256, qty, unite, decision, verdict, decided_at
     ) SELECT gen_random_uuid(),id,'LOT',source_id,'pg-receipt','pg-approved',qty_released,unite,'FULL','CONFORME',now()
       FROM inspected`,
    [ids.lot, ids.article, qty],
  );
}


async function prepareFixturePack(db: Pool, id: string) {
  const policy = await shipmentRepository.readShipmentPolicy(db, id);
  if (!policy) throw new Error("Missing shipment policy");
  const { qualityRelease } = policy;
  expect(policy.preview.blockers.map(b => b.code)).toEqual(["DOCUMENT_PACK_REQUIRED"]);
  await db.query(
    `INSERT INTO public.bon_livraison_pack_versions (
       bon_livraison_id, version, status, checksum_sha256, quality_release_state, quality_release_preview_sha256, quality_policy_sha256
     ) VALUES ($1,1,'GENERATED','pg-cart-pack',$2,$3,$4)`,
    [id, qualityRelease.state, qualityRelease.preview_sha256, qualityRelease.policy?.rules_sha256 ?? null],
  );
  expect((await shipmentRepository.repoGetLivraisonShipmentPreview(id))?.blockers).toEqual([]);
  const preview = await deliveryRepository.repoGetLivraisonPreparationPreview(id);
  if (!preview) throw new Error("Expected a preparation preview");
  return preview;
}


async function shipPartialFixture(db: Pool, id: string, key: string) {
  const preview = await prepareFixturePack(db, id);


  const args={bon_livraison_id:id,body:{expected_shipping_version:preview.shipping_version,preview_hash:preview.preview_hash},user_id:7,idempotency_key:key};
  const first=await deliveryRepository.repoShipLivraison(args);
  const replay=await deliveryRepository.repoShipLivraison(args);
  expect(replay.idempotent_replay).toBe(true);
  expect(replay.stock_movement_ids).toEqual(first.stock_movement_ids);
}


const recoveryAudit = {user_id:7,ip:null,user_agent:null,device_type:null,os:null,browser:null,path:'/integration/recovery',page_key:'livraisons',client_session_id:null};
async function installRecoverySchema(db: Pool) {
  await db.query(`
    ALTER TABLE public.articles ADD COLUMN IF NOT EXISTS code text DEFAULT 'PT-INT',ADD COLUMN IF NOT EXISTS designation text DEFAULT 'Pièce';
    ALTER TABLE public.clients ADD COLUMN client_code text DEFAULT 'CLI-INT';
    ALTER TABLE public.commande_client ADD COLUMN code_client text DEFAULT 'PO-INT';
    CREATE TABLE public.commande_historique(id bigserial PRIMARY KEY,commande_id bigint NOT NULL,nouveau_statut text NOT NULL,date_action timestamptz NOT NULL DEFAULT now());
    ALTER TABLE public.delivery_promise_roots ADD COLUMN initial_due_date date DEFAULT '2026-09-01';
    ALTER TABLE public.stock_reservations ADD COLUMN expires_at timestamptz,ADD COLUMN released_by integer,ADD COLUMN row_version integer DEFAULT 1;
    ALTER TABLE public.bon_livraison ADD COLUMN date_livraison date,ADD COLUMN transporteur text,ADD COLUMN tracking_number text,ADD COLUMN commentaire_client text,ADD COLUMN reception_nom_signataire text,ADD COLUMN reception_date_signature timestamptz;
    CREATE TABLE public.quality_documents (
      id uuid PRIMARY KEY, entity_type text, entity_id uuid, document_type text, version int, revision text,
      original_name text, mime_type text, size_bytes bigint, sha256 text, removed_at timestamptz,
      decision_evidence boolean, confidentiality text
    );
    CREATE TABLE public.users(id integer PRIMARY KEY,username text,name text,surname text);
    CREATE TABLE public.adresse_livraison(delivery_address_id uuid PRIMARY KEY,name text,street text,house_number text,postal_code text,city text,country text);
    ALTER TABLE public.commande_ligne ADD COLUMN quantite numeric(18,3) DEFAULT 10,ADD COLUMN article_id uuid,ADD COLUMN piece_technique_version_id uuid;
    ALTER TABLE public.commande_ligne ALTER COLUMN delai_client TYPE date USING delai_client::date;
    ALTER TABLE public.commande_ligne_affaire_allocation ADD COLUMN qty_to_produce numeric(18,3) DEFAULT 0;
    ALTER TABLE public.stock_batches ADD COLUMN lot_id uuid;
    ALTER TABLE public.lots ADD COLUMN IF NOT EXISTS origin_stock_scope text,ADD COLUMN IF NOT EXISTS stock_scope text,ADD COLUMN piece_technique_version_id uuid,ADD COLUMN expiry_at timestamptz;
    ALTER TABLE public.emplacements ADD COLUMN location_type text DEFAULT 'STORAGE',ADD COLUMN is_scrap boolean DEFAULT false,ADD COLUMN allow_inbound boolean DEFAULT true,ADD COLUMN allow_outbound boolean DEFAULT true;
    CREATE TABLE public.warehouses(id uuid PRIMARY KEY,stock_scope text DEFAULT 'NEW');
    CREATE TABLE public.pieces_techniques(id uuid PRIMARY KEY,commercial_scope text, client_id uuid,code_client text,code_piece text);
    CREATE TABLE public.piece_technique_versions(id uuid PRIMARY KEY,piece_technique_id uuid,indice text);
    CREATE VIEW public.v_technical_stock_compatibility_832 AS SELECT id AS stock_version_id,id AS target_version_id FROM public.piece_technique_versions;
    CREATE TABLE public.affaire(id bigint PRIMARY KEY,reference text,statut text DEFAULT 'OUVERTE',delivery_readiness_state text DEFAULT 'READY_FOR_BL');
    CREATE TABLE public.old_stock_document_references (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), lot_id uuid, location text, type text, label text,
      created_at timestamptz DEFAULT now(), created_by int
    );
    CREATE TABLE public.stock_lane_locations(location_id uuid PRIMARY KEY,lane text);
    CREATE TABLE public.stock_lane_destinations(lane text PRIMARY KEY,location_id uuid);
    CREATE TABLE public.stock_command_receipts(actor_user_id integer,idempotency_key text,request_hash text,command_type text,resource_type text,resource_id text,request_payload jsonb,result_payload jsonb,correlation_id uuid,UNIQUE(actor_user_id,idempotency_key));
    CREATE TABLE public.quality_control(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),lot_id uuid,source_type text,source_id text,qty_released numeric DEFAULT 0,qty_held numeric DEFAULT 0,qty_consumed numeric DEFAULT 0,unite text DEFAULT 'u',validation_date timestamptz,verdict text,trigger_type text,reception_ligne_id uuid,control_date timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now());
    ALTER TABLE public.quality_control ADD COLUMN of_id bigint, ADD COLUMN article_id uuid;
    ALTER TABLE public.pieces_techniques ADD COLUMN famille_id uuid;
    CREATE TABLE public.quality_control_plan (
      id uuid PRIMARY KEY, code text, version int, status text, trigger_type text, article_id uuid,
      piece_technique_id uuid, piece_version_id uuid, famille_id uuid, operation_code text, fournisseur_id uuid,
      effective_from timestamptz, effective_to timestamptz
    );
    CREATE TABLE public.non_conformity(
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), affaire_id bigint, of_id bigint, bon_livraison_id uuid,
      piece_technique_id uuid, lot_id uuid, description text, severity public.quality_nc_severity,
      status public.quality_nc_status, reference text NOT NULL DEFAULT 'NC-INT-001', reception_ligne_id uuid NULL, control_id uuid NULL,
      detected_by integer, created_by integer, updated_by integer
    );
    CREATE TABLE public.non_conformity_dispositions(
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), non_conformity_id uuid NOT NULL,
      disposition_type text NULL, qty numeric NULL, unite text NULL, comment text NULL,
      decided_by integer NULL, decided_at timestamptz NOT NULL DEFAULT now(), stock_movement_id uuid NULL,
      created_by integer, updated_by integer, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE public.quality_event_log(
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), entity_type text NOT NULL, entity_id uuid NOT NULL,
      event_type text NOT NULL, user_id integer NOT NULL, old_values jsonb NULL, new_values jsonb NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE public.articles_matiere(article_id uuid PRIMARY KEY, barre_a_decouper boolean NOT NULL DEFAULT false);
    CREATE TABLE public.quality_release_decision (
      id uuid PRIMARY KEY, quality_control_id uuid, derogation_id uuid, decided_at timestamptz,
      decision text, idempotency_key text, object_id text, object_type text, preview_sha256 text,
      qty numeric, unite text, verdict text
    );
    CREATE TABLE public.quality_derogation(id uuid PRIMARY KEY,status text,valid_to timestamptz);
    CREATE TABLE public.of_material_consumptions(
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), stock_movement_line_id uuid, reservation_id uuid,
      stock_movement_id uuid, of_id bigint, article_id uuid, lot_id uuid, status text, qty numeric, unit_code text,
      compensated_by_id uuid, compensates_id uuid
    );
    CREATE TABLE public.reception_stock_portions(id uuid PRIMARY KEY,source_lot_id uuid,receipt_line_id uuid,stock_quantity numeric,stock_movement_id uuid,packaging_id uuid,stock_lot_id uuid);
    CREATE TABLE public.reception_fournisseur_lignes(id uuid PRIMARY KEY,stock_unit text,lot_id uuid,receipt_quality_required boolean,
      qty_received numeric NOT NULL DEFAULT 0,stock_conversion_coef numeric NULL,processing_reconciliation_required boolean NOT NULL DEFAULT false,processing_policy text NULL);
    CREATE TABLE public.reception_packaging(id uuid PRIMARY KEY,voided_at timestamptz);
    CREATE TABLE public.stock_lot_genealogy_edges(parent_lot_id uuid, child_lot_id uuid,
      operation_type text, qty_contributed numeric, unit_code text);
    CREATE TABLE public.reception_processing_events(receipt_line_id uuid, event_type text, details jsonb);
    CREATE TABLE public.consumable_receipt_admissions(id uuid PRIMARY KEY,quantity numeric,unit text,receipt_line_id uuid,lot_id uuid);
  `);
}

async function installCurrentBoundarySchema(db: Pool) {
  // Keep the fixture's stock flow behind the same receipt evidence and Finance
  // locks as the current repositories. These are local test tables only.
  await db.query(`
    INSERT INTO public.users(id, username) VALUES (7, 'stock-fixture');
    ALTER TABLE public.stock_reservations ADD COLUMN of_component_requirement_id uuid;
    ALTER TABLE public.lots ADD COLUMN IF NOT EXISTS lot_status_note text;
    ALTER TABLE public.stock_batches ADD COLUMN IF NOT EXISTS qty_depreciated numeric(18,3) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
    ALTER TABLE public.delivery_promise_shipments ADD COLUMN IF NOT EXISTS departure_due_date_at_shipment date;
    ALTER TABLE public.quality_control ADD COLUMN IF NOT EXISTS status text,
      ADD COLUMN delivery_allocation_id uuid, ADD COLUMN qty_population numeric;
    ALTER TABLE public.clients ADD COLUMN blocked boolean NOT NULL DEFAULT false;
    ALTER TABLE public.commande_client ADD COLUMN currency text NOT NULL DEFAULT 'EUR',
      ADD COLUMN remise_globale numeric NOT NULL DEFAULT 0,
      ADD COLUMN delivery_prepayment_requirement text NOT NULL DEFAULT 'NOT_REQUIRED',
      ADD COLUMN fulfilment_mode text NOT NULL DEFAULT 'STOCK';
    ALTER TABLE public.commande_ligne ADD COLUMN prix_unitaire_ht numeric NOT NULL DEFAULT 1,
      ADD COLUMN remise_ligne numeric NOT NULL DEFAULT 0, ADD COLUMN taux_tva numeric NOT NULL DEFAULT 20;
    CREATE TABLE public.stock_lot_trace_references (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), lot_id uuid NOT NULL REFERENCES public.lots(id),
      reference_type text NOT NULL, reference_value text NOT NULL, created_by integer,
      UNIQUE(lot_id, reference_type, reference_value)
    );
    CREATE TABLE public.delivery_affair_prepayment_terms (
      allocation_id bigint PRIMARY KEY, requirement text NOT NULL, row_version integer NOT NULL DEFAULT 1,
      proforma_line_id uuid
    );
    CREATE TABLE public.proforma_client (id uuid PRIMARY KEY, status text, reference text);
    CREATE TABLE public.proforma_affair_lines (id uuid PRIMARY KEY, proforma_id uuid, source_revision text);
    CREATE TABLE public.delivery_affair_billing_shares (
      id uuid PRIMARY KEY, allocation_id bigint, billed_client_id text, quantity numeric, active boolean
    );
    CREATE TABLE public.production_material_debits (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), of_id bigint NOT NULL, compensates_id uuid NULL
    );
    CREATE TABLE public.production_material_debit_sources (
      debit_id uuid NOT NULL, reservation_id uuid NOT NULL, stock_movement_id uuid NULL,
      actual_qty numeric NULL
    );
    CREATE TABLE public.production_consolidations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), producer_of_id bigint, state text);
    CREATE TABLE public.production_consolidation_allocations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), consolidation_id uuid, source_of_id bigint,
      quantity numeric, received_quantity numeric NOT NULL DEFAULT 0, due_date date, state text, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE public.production_consolidation_receipt_allocations (
      allocation_id uuid, movement_id uuid, lot_id uuid, quantity numeric,
      PRIMARY KEY(allocation_id, movement_id)
    );
    CREATE TABLE public.delivery_urgency_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text);
    CREATE TABLE public.delivery_urgency_recoveries (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid, donor_allocation_id bigint,
      recovery_of_id bigint, quantity numeric, donor_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb
    );
    CREATE TABLE public.delivery_urgency_replenishments (recovery_id uuid, receipt_id uuid, reservation_id uuid, lot_id uuid, quantity numeric, created_by integer);
    CREATE TABLE public.of_component_requirements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), component_of_id bigint, consuming_of_id bigint,
      component_kind text, component_piece_technique_version_id uuid, component_article_id uuid, required_qty numeric, status text, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE public.of_operations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), of_id bigint NOT NULL, revision_id uuid, phase int
    );
    CREATE TABLE public.of_revisions(id uuid PRIMARY KEY, statut text);
    CREATE TABLE public.workshop_operation_settings(of_operation_id uuid PRIMARY KEY, settings jsonb);
    CREATE TABLE public.facture_source_allocations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), source_type text, source_line_id text,
      allocation_status text, quantity_consumed numeric NOT NULL DEFAULT 0, facture_id uuid NULL
    );
    CREATE TABLE public.facture (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), statut text);
    CREATE TABLE public.subcontract_operation_completions(operation_id uuid PRIMARY KEY, evidence jsonb NOT NULL DEFAULT '{}'::jsonb);
    CREATE TABLE public.reception_subcontract_origins(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), receipt_line_id uuid, package_id uuid, quantity numeric);
    CREATE TABLE public.subcontract_work_packages(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), of_operation_id uuid, supplier_order_line_id uuid);
    CREATE TABLE public.subcontract_purchase_origins(line_id uuid, operation_id uuid, preparation_snapshot jsonb);
    CREATE TABLE public.cerp_intercompany_external_fulfilment_receipts (
      message_id uuid PRIMARY KEY, buyer_sales_order_id bigint, destination_company_id uuid,
      source_company_id uuid, receipt_id text, dispatched_at timestamptz, environment text
    );
    CREATE TABLE public.cerp_intercompany_external_fulfilment_receipt_lines (
      message_id uuid NOT NULL, line_no integer NOT NULL, buyer_sales_order_line_id bigint,
      buyer_purchase_order_line_id uuid, seller_delivery_line_id text, quantity numeric, unit text,
      PRIMARY KEY(message_id, line_no)
    );
    CREATE TABLE public.cerp_intercompany_requests (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), buyer_company_id uuid, buyer_purchase_order_id text,
      buyer_legal_snapshot jsonb, final_delivery_address_snapshot jsonb, created_at timestamptz DEFAULT now(),
      buyer_sales_order_id text, relation_id uuid, revision integer, supplier_sales_order_id bigint, state text
    );
    CREATE TABLE public.production_loss_complements(source_of_id bigint, source_operation_id uuid, complement_of_id bigint, quantity numeric);
    CREATE TABLE public.delivery_promise_departure_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), root_id uuid NOT NULL,
      part_id uuid NOT NULL, root_version bigint NOT NULL, due_date date NOT NULL,
      actor_id integer NOT NULL, request_key text NOT NULL, request jsonb NOT NULL,
      reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(actor_id, request_key), UNIQUE(root_id, part_id, root_version)
    );
  `);
  const stockPatch = readFileSync(repoPath('db/patches/20260723_stock_traceability_225.sql'), 'utf8');
  const immutableEvidence = stockPatch.match(/CREATE OR REPLACE FUNCTION public\.fn_protect_stock_immutable_evidence\(\)[\s\S]*?\$\$;/);
  if (!immutableEvidence) throw new Error('Canonical immutable-evidence function missing');
  await db.query(immutableEvidence[0]);
  const availabilityView = stockPatch.match(/CREATE OR REPLACE VIEW public\.v_stock_availability_225 AS[\s\S]*?COMMENT ON VIEW public\.v_stock_availability_225 IS[\s\S]*?;/);
  if (!availabilityView) throw new Error('Canonical stock availability view missing');
  await db.query(availabilityView[0]);
  await db.query(readFileSync(repoPath('db/patches/20261009_production_receipt_lane_assignments_1029.sql'), 'utf8'));
  const financePatch = readFileSync(repoPath('db/patches/20261013_proforma_affair_funding_1268.sql'), 'utf8');
  const epochStart = financePatch.indexOf('CREATE TABLE IF NOT EXISTS public.delivery_prepayment_epoch_1268');
  const epochEnd = financePatch.indexOf('CREATE OR REPLACE FUNCTION public.fn_touch_delivery_prepayment_1268()');
  if (epochStart < 0 || epochEnd <= epochStart) throw new Error('Canonical Finance lock boundary missing');
  await db.query(financePatch.slice(epochStart, epochEnd));
}
async function seedRecovery(db:Pool) {
  await seedDeliveryScenario(db);
  await db.query('INSERT INTO public.warehouses(id) VALUES($1)',[ids.warehouse]);
  await db.query('INSERT INTO public.pieces_techniques(id,client_id) VALUES($1,$2)',[ids.pieceTechnique,ids.client]);
  await db.query("INSERT INTO public.piece_technique_versions(id,piece_technique_id,indice) VALUES($1,$1,'A')",[ids.pieceTechnique]);
  await db.query('UPDATE public.commande_ligne SET quantite=3,article_id=$1,piece_technique_version_id=$2',[ids.article,ids.pieceTechnique]);
  await db.query('UPDATE public.commande_ligne_affaire_allocation SET qty_ordered=3,qty_reserved=3,qty_remaining=3');
  await db.query('UPDATE public.stock_reservations SET qty_reserved=3');
  await db.query('UPDATE public.stock_levels SET qty_total=3,qty_reserved=3');
  await db.query('UPDATE public.stock_batches SET qty_total=3,qty_reserved=3,lot_id=$1',[ids.lot]);
  await db.query("UPDATE public.lots SET source_scope='OLD'");
  await db.query("INSERT INTO public.old_stock_document_references(lot_id,location) VALUES($1,'/fixture/old-proof.pdf')",[ids.lot]);
  await db.query("INSERT INTO public.stock_lane_locations(location_id,lane) VALUES($1,'FREE')",[ids.location]);
  await db.query(`WITH root AS (INSERT INTO public.delivery_promise_roots(allocation_id) VALUES(900) RETURNING id)
    INSERT INTO public.delivery_promise_parts(root_id,quantity,due_date) SELECT id,3,'2026-09-01' FROM root`);
  await scanDeparture(3);
  const bl=await deliveryRepository.repoCreateLivraisonFromReservations({body:{items:[{reservation_id:ids.reservation,qty:3}]},user_id:7,idempotency_key:'recovery-cancel-bl'});
  await deliveryRepository.repoUpdateLivraisonStatus(bl.id,'CANCELLED',7,{commentaire:'Annulation avant expédition, recette isolée'});
  return bl;
}
async function recoverCurrent(key:string){
  const preview=await recoveryRepository.repoPreviewDeliveryStockRecovery(900);
  return recoveryRepository.repoReserveDeliveryStockRecovery({allocationId:900,previewHash:preview.preview_hash,reason:'Reprise de la réservation',idempotencyKey:key,audit:recoveryAudit});
}

describePg("stock/delivery repositories — isolated PostgreSQL invariants", () => {
  beforeAll(async () => {
    requireSafeIntegrationDatabase();
    harnessPool = new Pool({ connectionString: integrationDatabaseUrl });
    await installMinimalSchema(harnessPool);
    // Include the actual deployed index: omitting it hid second-BL failures.
    await harnessPool.query(`CREATE UNIQUE INDEX bl_allocations_reservation_226_uq
      ON public.bon_livraison_ligne_allocations(reservation_id) WHERE reservation_id IS NOT NULL`);
    await applyPartialDeliveryScope(harnessPool);
    await installRecoverySchema(harnessPool);
    await installCurrentBoundarySchema(harnessPool);

    // Import only after the safety check so the production singleton pool is
    // bound to this disposable test database, never a developer's .env URL.
    const databaseModule = await import("../config/database");
    applicationPool = databaseModule.default;
    receiptRepository = await import("../module/production/repository/production-receipts.repository");
    qualityRepository = await import("../module/qualite/repository/qualite.repository");
    stockRepository = await import("../module/stock/repository/stock.repository");
    deliveryRepository = await import("../module/livraisons/repository/livraisons.repository");
    shipmentRepository = await import("../module/livraisons/repository/livraisons-shipment.repository");
    commandeRepository = await import("../module/commande-client/repository/commande-client.repository");
    recoveryRepository = await import("../module/livraisons/repository/delivery-stock-recovery.repository");
  });

  beforeEach(async () => {
    if (!harnessPool) throw new Error("Integration pool was not initialized");
    await harnessPool.query("TRUNCATE public.commande_historique,public.pieces_techniques,public.piece_technique_versions,public.affaire,public.warehouses,public.old_stock_document_references,public.stock_lane_locations,public.stock_lane_destinations,public.stock_command_receipts,public.quality_control,public.non_conformity,public.non_conformity_dispositions,public.quality_release_decision,public.quality_derogation");
    await clearScenario(harnessPool);
  });

  it("serializes a duplicate OF receipt and reserves only the still-needed quantity", async () => {
    if (!harnessPool) throw new Error("Integration pool was not initialized");
    const { expectedOfUpdatedAt } = await seedReceiptScenario(harnessPool);
    await harnessPool.query("UPDATE public.articles SET unite = NULL WHERE id = $1", [ids.article]);
    const body = {
      article_id: ids.article,
      qty_ok: 12,
      qty_scrap: 0.5,
      qty_rework: 1,
      unite: null,
      location_id: ids.location,
      lot_mode: "NEW" as const,
      expected_of_updated_at: expectedOfUpdatedAt,
      quality_status: "QUARANTAINE" as const,
      commentaire: "Réception intégration",
    };
    const audit = {
      user_id: 7,
      ip: null,
      user_agent: null,
      device_type: null,
      os: null,
      browser: null,
      path: "/integration/of-receipt",
      page_key: "production",
      client_session_id: null,
    };

    const [first, replay] = await Promise.all([
      receiptRepository.repoCreateOfReceipt({
        of_id: 101,
        body,
        audit,
        idempotency_key: "of-receipt-idempotency-001",
      }),
      receiptRepository.repoCreateOfReceipt({
        of_id: 101,
        body,
        audit,
        idempotency_key: "of-receipt-idempotency-001",
      }),
    ]);

    const results = [first, replay];
    expect(results.filter((result) => !result.idempotent_replay)).toHaveLength(1);
    expect(results.filter((result) => result.idempotent_replay)).toHaveLength(1);
    expect(new Set(results.map((result) => result.stock_movement_id))).toHaveLength(1);
    expect(new Set(results.map((result) => result.lot_id))).toHaveLength(1);
    expect(results.every((result) => result.qty_scrap === 0.5 && result.qty_rework === 1)).toBe(true);
    expect(results.every((result) => result.auto_reserved_qty === 0 && result.available_qty === 0)).toBe(true);
    const postedUnits = await harnessPool.query(
      "SELECT unite FROM public.stock_movement_lines WHERE movement_id = $1", [first.stock_movement_id]
    );
    expect(postedUnits.rows).toEqual([{ unite: "u" }]);
    const receivedLotId = first.lot_id;
    if (!first.non_conformity_id) throw new Error("Expected a non-conformity for the scrapped/reworked receipt");
    await harnessPool.query(
      `INSERT INTO public.non_conformity_dispositions(non_conformity_id) VALUES($1::uuid)`,
      [first.non_conformity_id]
    );
    await harnessPool.query(
      `INSERT INTO public.quality_control (lot_id, source_type, source_id, qty_released, qty_held, qty_consumed, unite, validation_date, verdict, status)
       VALUES ($1::uuid, 'LOT', $1::uuid::text, 12, 0, 0, 'u', now(), 'LIBERE', 'VALIDATED')`,
      [receivedLotId]
    );
    await harnessPool.query(`UPDATE public.lots SET lot_status = 'LIBERE' WHERE id = $1::uuid`, [receivedLotId]);
    await receiptRepository.reconcileReleasedConsolidationLot(harnessPool, receivedLotId, 7);

    const receiptCount = await harnessPool.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM public.of_receipts`);
    const movementCount = await harnessPool.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM public.stock_movements`);
    const output = await harnessPool.query<{ qty_ok: number; qty_scrap: number; qty_rework: number }>(
      `SELECT qty_ok::float8 AS qty_ok, qty_scrap::float8 AS qty_scrap, qty_rework::float8 AS qty_rework
       FROM public.of_output_lots WHERE of_id = 101`
    );
    const reservation = await harnessPool.query<{ qty_reserved: number; qty_consumed: number; qty_prepared: number }>(
      `SELECT qty_reserved::float8 AS qty_reserved, qty_consumed::float8 AS qty_consumed, qty_prepared::float8 AS qty_prepared
       FROM public.stock_reservations`
    );
    const allocation = await harnessPool.query<{ qty_reserved: number; qty_from_stock: number }>(
      `SELECT qty_reserved::float8 AS qty_reserved, qty_from_stock::float8 AS qty_from_stock
       FROM public.commande_ligne_affaire_allocation WHERE id = 900`
    );
    const stock = await harnessPool.query<{ total: number; reserved: number }>(
      `SELECT qty_total::float8 AS total, qty_reserved::float8 AS reserved FROM public.stock_levels`
    );

    expect(countValue(receiptCount.rows[0])).toBe(1);
    expect(countValue(movementCount.rows[0])).toBe(1);
    expect(output.rows).toEqual([{ qty_ok: 12, qty_scrap: 0.5, qty_rework: 1 }]);
    expect(reservation.rows).toEqual([{ qty_reserved: 10, qty_consumed: 0, qty_prepared: 0 }]);
    expect(allocation.rows).toEqual([{ qty_reserved: 10, qty_from_stock: 10 }]);
    expect(stock.rows).toEqual([{ total: 12, reserved: 10 }]);
    const commandReceipts = await commandeRepository.repoGetCommandeStockReceipts("42");
    expect(commandReceipts.items).toEqual([
      expect.objectContaining({
        of_id: 101,
        of_number: "OF-INT-101",
        qty_good_produced: 12,
        qty_stocked: 12,
        qty_reserved_for_affaire: 10,
        qty_expected: 10,
        output_lots: [{ lot_id: receivedLotId, lot_code: first.lot_code, qty: 12 }],
      }),
    ]);
  });

  it("reserves full OLD, split OLD/NEW, partial and empty stock in deterministic FIFO order", async () => {
    if (!harnessPool) throw new Error("Integration pool was not initialized");
    await seedCommonLocation(harnessPool);

    const articleOld = "20000000-0000-4000-8000-000000000001";
    const articleSplit = "20000000-0000-4000-8000-000000000002";
    const articlePartial = "20000000-0000-4000-8000-000000000003";
    const articleEmpty = "20000000-0000-4000-8000-000000000004";
    const articleIds = [articleOld, articleSplit, articlePartial, articleEmpty];
    for (const articleId of articleIds) {
      await harnessPool.query(
        `INSERT INTO public.articles (id, article_type, is_active, unite) VALUES ($1::uuid, 'PIECE_TECHNIQUE', true, 'u')`,
        [articleId]
      );
    }

    const stockFixtures = [
      {
        articleId: articleOld,
        levelId: "21000000-0000-4000-8000-000000000001",
        lots: [
          ["22000000-0000-4000-8000-000000000001", "LOT-OLD-ONLY", "OLD", "2026-01-01", 4],
        ],
      },
      {
        articleId: articleSplit,
        levelId: "21000000-0000-4000-8000-000000000002",
        lots: [
          ["22000000-0000-4000-8000-000000000002", "LOT-OLD-FIRST", "OLD", "2026-01-01", 3],
          ["22000000-0000-4000-8000-000000000003", "LOT-OLD-SECOND", "OLD", "2026-02-01", 2],
          ["22000000-0000-4000-8000-000000000004", "LOT-NEW-EARLY", "NEW", "2025-01-01", 10],
        ],
      },
      {
        articleId: articlePartial,
        levelId: "21000000-0000-4000-8000-000000000003",
        lots: [
          ["22000000-0000-4000-8000-000000000005", "LOT-PARTIAL-OLD", "OLD", "2026-01-01", 3],
          ["22000000-0000-4000-8000-000000000006", "LOT-PARTIAL-NEW", "NEW", "2026-01-01", 5],
        ],
      },
    ] as const;

    for (const fixture of stockFixtures) {
      const total = fixture.lots.reduce((sum, lot) => sum + Number(lot[4]), 0);
      await harnessPool.query(
        `INSERT INTO public.stock_levels (
           id, article_id, unit_id, warehouse_id, location_id, qty_total, qty_reserved, created_by, updated_by
         ) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,0,7,7)`,
        [fixture.levelId, fixture.articleId, ids.unit, ids.warehouse, ids.location, total]
      );
      for (const [lotId, lotCode, scope, receivedAt, qty] of fixture.lots) {
        await harnessPool.query(
          `INSERT INTO public.lots (id, article_id, lot_code, lot_status, source_scope, received_at)
           VALUES ($1::uuid,$2::uuid,$3,'LIBERE',$4,$5::date)`,
          [lotId, fixture.articleId, lotCode, scope, receivedAt]
        );
        await harnessPool.query(
          `INSERT INTO public.stock_batches (id, stock_level_id, lot_id, batch_code, qty_total, qty_reserved)
           VALUES (gen_random_uuid(),$1::uuid,$2::uuid,$3,$4,0)`,
          [fixture.levelId, lotId, lotCode, qty]
        );
        if (scope === "NEW") {
          await harnessPool.query(
            `INSERT INTO public.quality_control (lot_id, source_type, source_id, qty_released, qty_held, qty_consumed, unite, validation_date, verdict, status)
             VALUES ($1::uuid, 'LOT', $1::text, $2, 0, 0, 'u', now(), 'LIBERE', 'VALIDATED')`,
            [lotId, qty]
          );
        }
      }
    }

    const targets = [
      { allocation_id: 900, commande_ligne_id: 40, livraison_affaire_id: 700, article_id: articleOld, requested_qty: 4 },
      { allocation_id: 901, commande_ligne_id: 41, livraison_affaire_id: 700, article_id: articleSplit, requested_qty: 7 },
      { allocation_id: 902, commande_ligne_id: 42, livraison_affaire_id: 700, article_id: articlePartial, requested_qty: 10 },
      { allocation_id: 903, commande_ligne_id: 43, livraison_affaire_id: 700, article_id: articleEmpty, requested_qty: 4 },
    ];
    await harnessPool.query(`INSERT INTO public.warehouses (id) VALUES ($1::uuid)`, [ids.warehouse]);
    await harnessPool.query(`INSERT INTO public.commande_client (id, numero, client_id) VALUES (42, 'CMD-FIFO', $1::uuid)`, [ids.client]);
    await harnessPool.query(`INSERT INTO public.affaire (id, reference) VALUES (700, 'AFF-FIFO')`);
    for (const target of targets) {
      await harnessPool.query(
        `INSERT INTO public.commande_ligne (id, commande_id, designation, code_piece, unite, article_id)
         VALUES ($1, 42, $2, $2, 'u', $3::uuid)`,
        [target.commande_ligne_id, `FIFO-${target.commande_ligne_id}`, target.article_id]
      );
      await harnessPool.query(
        `INSERT INTO public.commande_ligne_affaire_allocation (
           id, commande_id, commande_ligne_id, livraison_affaire_id, article_ref_id,
           qty_ordered, qty_reserved, qty_delivered, qty_remaining
         ) VALUES ($1, 42, $2, 700, $3::uuid, $4, 0, 0, $4)`,
        [target.allocation_id, target.commande_ligne_id, target.article_id, target.requested_qty]
      );
    }

    const reservationClient = await harnessPool.connect();
    let reservationIds: string[] = [];
    try {
      await reservationClient.query("BEGIN");
      reservationIds = await commandeRepository.reserveCommandeStockForLaterDelivery(reservationClient, {
        commande_id: 42,
        livraison_affaire_id: 700,
        user_id: 7,
        analysis_lines: targets.map((target) => ({
          commande_ligne_id: target.commande_ligne_id,
          code_piece: null,
          article_id: target.article_id,
          article_code: null,
          article_designation: null,
          piece_technique_id: null,
          piece_code: null,
          piece_designation: null,
          requested_qty: target.requested_qty,
          old_available_qty: 0,
          old_used_qty: 0,
          new_available_qty: 0,
          new_used_qty: 0,
          available_qty: 0,
          available_used_qty: 0,
          shortage_qty: 0,
          proposed_production_qty: 0,
          status: "FULL" as const,
        })),
        quantities_by_line: new Map([[40, 4], [41, 7], [42, 8]]),
      });
      await reservationClient.query("COMMIT");
    } catch (error) {
      await reservationClient.query("ROLLBACK");
      throw error;
    } finally {
      reservationClient.release();
    }

    expect(reservationIds).toHaveLength(6);

    const persisted = await harnessPool.query<{
      commande_ligne_affaire_allocation_id: number;
      livraison_affaire_id: number;
      lot_code: string;
      source_scope: string;
      qty_reserved: number;
    }>(
      `SELECT r.commande_ligne_affaire_allocation_id::int, r.livraison_affaire_id::int,
              l.lot_code, r.source_scope, r.qty_reserved::float8 AS qty_reserved
       FROM public.stock_reservations r
       JOIN public.lots l ON l.id = r.lot_id
       ORDER BY r.commande_ligne_affaire_allocation_id,
         CASE r.source_scope WHEN 'OLD' THEN 0 ELSE 1 END,
         l.received_at, l.id`
    );
    expect(persisted.rows.map((row) => [
      row.commande_ligne_affaire_allocation_id,
      row.livraison_affaire_id,
      row.lot_code,
      row.source_scope,
      row.qty_reserved,
    ])).toEqual([
      [900, 700, "LOT-OLD-ONLY", "OLD", 4],
      [901, 700, "LOT-OLD-FIRST", "OLD", 3],
      [901, 700, "LOT-OLD-SECOND", "OLD", 2],
      [901, 700, "LOT-NEW-EARLY", "NEW", 2],
      [902, 700, "LOT-PARTIAL-OLD", "OLD", 3],
      [902, 700, "LOT-PARTIAL-NEW", "NEW", 5],
    ]);

    const levels = await harnessPool.query<{ article_id: string; qty_reserved: number }>(
      `SELECT article_id::text, qty_reserved::float8 AS qty_reserved
       FROM public.stock_levels ORDER BY article_id`
    );
    expect(levels.rows).toEqual([
      { article_id: articleOld, qty_reserved: 4 },
      { article_id: articleSplit, qty_reserved: 7 },
      { article_id: articlePartial, qty_reserved: 8 },
    ]);
  });

  it("rejects an explicitly blank physical OF when the reserved lot expects an OF", async () => {
    if (!harnessPool) throw new Error("Harness pool not initialized");
    await seedDeliveryScenario(harnessPool);
    await harnessPool.query(
      `INSERT INTO public.ordres_fabrication (
         id, numero, piece_technique_id, article_id, commande_ligne_id, affaire_id, quantite_bonne
       ) VALUES (101, 'OF-INT-101', $1::uuid, $2::uuid, 43, 700, 10)`,
      [ids.pieceTechnique, ids.article]
    );
    await harnessPool.query(
      `UPDATE public.stock_reservations SET of_id = 101 WHERE id = $1::uuid`,
      [ids.reservation]
    );

    await expect(
      deliveryRepository.repoVerifyPreparationLot(
        {
          reservation_id: ids.reservation,
          qty: 1,
          scanned_lot_code: "LOT-INT-001",
          of_number: null,
          mp_reference: null,
          tr_reference: null,
        },
        7
      )
    ).rejects.toMatchObject({
      status: 409,
      code: "OF_SCAN_MISMATCH",
    });
  });

  it("creates one BL from several lines and commands of the same client and destination", async () => {
    if (!harnessPool) throw new Error("Integration pool was not initialized");
    await seedDeliveryScenario(harnessPool);
    await seedAdditionalDeliveryReservation(harnessPool);

    await scanDeparture(3, ids.reservation, 2);
    const result = await deliveryRepository.repoCreateLivraisonFromReservations({
      body: {
        items: [
          { reservation_id: ids.reservation, qty: 3 },
          { reservation_id: ids.secondReservation, qty: 2 },
        ],
      },
      user_id: 7,
      idempotency_key: "delivery-prepare-multi-command-001",
    });

    const header = await harnessPool.query<{
      client_id: string;
      commande_id: number | null;
      affaire_id: number | null;
      adresse_livraison_id: string | null;
      statut: string;
    }>(
      `SELECT client_id::text, commande_id::bigint::int, affaire_id::bigint::int,
              adresse_livraison_id::text, statut
       FROM public.bon_livraison
       WHERE id = $1::uuid`,
      [result.id]
    );
    const lines = await harnessPool.query<{ commande_ligne_id: number }>(
      `SELECT commande_ligne_id::bigint::int
       FROM public.bon_livraison_ligne
       WHERE bon_livraison_id = $1::uuid
       ORDER BY commande_ligne_id`,
      [result.id]
    );

    expect(header.rows).toEqual([
      {
        client_id: ids.client,
        commande_id: null,
        affaire_id: null,
        adresse_livraison_id: ids.deliveryAddress,
        statut: "READY",
      },
    ]);
    expect(lines.rows).toEqual([{ commande_ligne_id: 43 }, { commande_ligne_id: 45 }]);
  });

  it("rejects carts that mix clients or delivery destinations", async () => {
    if (!harnessPool) throw new Error("Integration pool was not initialized");
    await seedDeliveryScenario(harnessPool);
    await seedAdditionalDeliveryReservation(harnessPool, { clientId: ids.otherClient, deliveryAddressId: ids.otherDeliveryAddress });
    await scanDeparture(1);
    await scanDeparture(1, ids.secondReservation);

    await expect(
      deliveryRepository.repoCreateLivraisonFromReservations({
        body: {
          items: [
            { reservation_id: ids.reservation, qty: 1 },
            { reservation_id: ids.secondReservation, qty: 1 },
          ],
        },
        user_id: 7,
        idempotency_key: "delivery-prepare-mixed-client-001",
      })
    ).rejects.toMatchObject({ status: 409, code: "MIXED_DELIVERY_CLIENT" });

    await clearScenario(harnessPool);
    await seedDeliveryScenario(harnessPool);
    await seedAdditionalDeliveryReservation(harnessPool, { deliveryAddressId: ids.otherDeliveryAddress });
    await scanDeparture(1);
    await scanDeparture(1, ids.secondReservation);

    await expect(
      deliveryRepository.repoCreateLivraisonFromReservations({
        body: {
          items: [
            { reservation_id: ids.reservation, qty: 1 },
            { reservation_id: ids.secondReservation, qty: 1 },
          ],
        },
        user_id: 7,
        idempotency_key: "delivery-prepare-mixed-address-001",
      })
    ).rejects.toMatchObject({ status: 409, code: "MIXED_DELIVERY_DESTINATION" });
  });

  it("permits only one concurrent preparation and ships its reservation exactly once on idempotent retry", async () => {
    if (!harnessPool) throw new Error("Integration pool was not initialized");
    await seedDeliveryScenario(harnessPool);
    await scanDeparture(5);
    const preparationBody = { items: [{ reservation_id: ids.reservation, qty: 5 }] };

    const prepared = await Promise.allSettled([
      deliveryRepository.repoCreateLivraisonFromReservations({
        body: preparationBody,
        user_id: 7,
        idempotency_key: "delivery-prepare-concurrent-a",
      }),
      deliveryRepository.repoCreateLivraisonFromReservations({
        body: preparationBody,
        user_id: 7,
        idempotency_key: "delivery-prepare-concurrent-b",
      }),
    ]);
    const successfulPreparation = prepared.find(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<DeliveryRepository["repoCreateLivraisonFromReservations"]>>> =>
        result.status === "fulfilled"
    );
    const rejectedPreparation = prepared.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (!successfulPreparation || !rejectedPreparation) throw new Error("Expected exactly one prepared delivery and one conflict");

    expect(prepared.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(prepared.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect((rejectedPreparation.reason as { code?: string }).code).toBe("RESERVATION_ALREADY_PREPARED");

    const preparedReservation = await harnessPool.query<{ qty_prepared: number; qty_consumed: number }>(
      `SELECT qty_prepared::float8 AS qty_prepared, qty_consumed::float8 AS qty_consumed
       FROM public.stock_reservations WHERE id = $1::uuid`,
      [ids.reservation]
    );
    const preparedBlCount = await harnessPool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM public.bon_livraison WHERE statut = 'READY'`
    );
    expect(preparedReservation.rows).toEqual([{ qty_prepared: 5, qty_consumed: 0 }]);
    expect(countValue(preparedBlCount.rows[0])).toBe(1);

    const preparation = successfulPreparation.value;

    await harnessPool.query(`WITH root AS (INSERT INTO public.delivery_promise_roots(allocation_id) VALUES(900) RETURNING id) INSERT INTO public.delivery_promise_parts(root_id,quantity,due_date) SELECT id,10,'2026-09-01' FROM root`);
    await releaseFixtureReceipt(harnessPool, 10);
    const preview = await prepareFixturePack(harnessPool, preparation.id);
    const shipmentBody = {
      expected_shipping_version: preview.shipping_version,
      preview_hash: preview.preview_hash,
    };
    const [shipped, replay] = await Promise.all([
      deliveryRepository.repoShipLivraison({
        bon_livraison_id: preparation.id,
        body: shipmentBody,
        user_id: 7,
        idempotency_key: "delivery-ship-idempotency-001",
      }),
      deliveryRepository.repoShipLivraison({
        bon_livraison_id: preparation.id,
        body: shipmentBody,
        user_id: 7,
        idempotency_key: "delivery-ship-idempotency-001",
      }),
    ]);

    const shipmentResults = [shipped, replay];
    expect(shipmentResults.filter((result) => !result.idempotent_replay)).toHaveLength(1);
    expect(shipmentResults.filter((result) => result.idempotent_replay)).toHaveLength(1);
    expect(new Set(shipmentResults.flatMap((result) => result.stock_movement_ids))).toHaveLength(1);

    const reservation = await harnessPool.query<{ qty_reserved: number; qty_consumed: number; qty_prepared: number; status: string }>(
      `SELECT qty_reserved::float8 AS qty_reserved, qty_consumed::float8 AS qty_consumed,
              qty_prepared::float8 AS qty_prepared, status
       FROM public.stock_reservations WHERE id = $1::uuid`,
      [ids.reservation]
    );
    const allocation = await harnessPool.query<{ qty_reserved: number; qty_delivered: number; qty_remaining: number; delivery_status: string }>(
      `SELECT qty_reserved::float8 AS qty_reserved, qty_delivered::float8 AS qty_delivered,
              qty_remaining::float8 AS qty_remaining, delivery_status
       FROM public.commande_ligne_affaire_allocation WHERE id = 900`
    );
    const stock = await harnessPool.query<{ total: number; reserved: number }>(
      `SELECT qty_total::float8 AS total, qty_reserved::float8 AS reserved FROM public.stock_levels`
    );
    const movements = await harnessPool.query<{ movement_type: string; status: string; qty: number }>(
      `SELECT movement_type::text AS movement_type, status, qty::float8 AS qty FROM public.stock_movements`
    );
    const allocationConsumption = await harnessPool.query<{ qty_consumed: number }>(
      `SELECT qty_consumed::float8 AS qty_consumed FROM public.bon_livraison_ligne_allocations`
    );
    const header = await harnessPool.query<{ statut: string; shipping_version: number }>(
      `SELECT statut, shipping_version FROM public.bon_livraison WHERE id = $1::uuid`,
      [preparation.id]
    );
    const outbox = await harnessPool.query<{ event_type: string; attempts: number; published_at: string | null }>(
      `SELECT event_type, attempts, published_at::text AS published_at
       FROM public.delivery_outbox WHERE aggregate_id = $1::uuid ORDER BY event_type`,
      [preparation.id]
    );

    const promises = await harnessPool.query<{quantity:number;due_date:string}>("SELECT quantity::float8 AS quantity,due_date_at_shipment::text AS due_date FROM public.delivery_promise_shipments");
    expect(promises.rows).toEqual([{quantity:5,due_date:'2026-09-01'}]);
    expect(reservation.rows).toEqual([{ qty_reserved: 10, qty_consumed: 5, qty_prepared: 0, status: "ACTIVE" }]);
    expect(allocation.rows).toEqual([{ qty_reserved: 5, qty_delivered: 5, qty_remaining: 5, delivery_status: "PARTIELLEMENT_LIVREE" }]);
    expect(stock.rows).toEqual([{ total: 5, reserved: 5 }]);
    expect(movements.rows).toEqual([{ movement_type: "OUT", status: "POSTED", qty: 5 }]);
    expect(allocationConsumption.rows).toEqual([{ qty_consumed: 5 }]);
    expect(header.rows).toEqual([{ statut: "SHIPPED", shipping_version: 2 }]);
    expect(outbox.rows).toEqual([
      { event_type: "DELIVERY.PRINT_REQUESTED", attempts: 0, published_at: null },
      { event_type: "DELIVERY.SHIPPED", attempts: 0, published_at: null },
    ]);

    // The remaining reservation can form another cart without re-reserving
    // stock or shipping anything during preparation.
    await expect(deliveryRepository.repoCreateLivraisonFromReservations({
      body: preparationBody, user_id: 7, idempotency_key: "delivery-no-rescan",
    })).rejects.toMatchObject({ status: 409, code: "LOT_VERIFICATION_REQUIRED" });
    await scanDeparture(5);
    const remainder = await deliveryRepository.repoCreateLivraisonFromReservations({
      body: preparationBody, user_id: 7, idempotency_key: "delivery-prepare-remainder",
    });
    expect(remainder.id).not.toBe(preparation.id);
    expect((await harnessPool.query("SELECT statut FROM public.bon_livraison WHERE id=$1", [remainder.id])).rows).toEqual([{ statut: "READY" }]);
    expect((await harnessPool.query("SELECT qty_prepared::float8 AS prepared,qty_consumed::float8 AS consumed FROM public.stock_reservations")).rows).toEqual([{ prepared: 5, consumed: 5 }]);
    expect(countValue((await harnessPool.query<{count:string}>("SELECT count(*)::text AS count FROM public.stock_movements")).rows[0])).toBe(1);
    expect(countValue((await harnessPool.query<{count:string}>("SELECT count(*)::text AS count FROM public.delivery_promise_shipments")).rows[0])).toBe(1);
  });

  it("preserves historical allocations while shipping one then two from the same reservation (#1124)", async () => {
    if (!harnessPool) throw new Error("Integration pool was not initialized");
    await seedDeliveryScenario(harnessPool);
    await harnessPool.query(`UPDATE public.stock_levels SET qty_total=3,qty_reserved=3;
      UPDATE public.stock_batches SET qty_total=3,qty_reserved=3;
      UPDATE public.stock_reservations SET qty_reserved=3;
      UPDATE public.commande_ligne_affaire_allocation SET qty_ordered=3,qty_reserved=3,qty_remaining=3;
      WITH root AS (INSERT INTO public.delivery_promise_roots(allocation_id) VALUES(900) RETURNING id)
      INSERT INTO public.delivery_promise_parts(root_id,quantity,due_date) SELECT id,3,'2026-09-01' FROM root;
      DROP INDEX public.bl_allocations_line_reservation_1124_uq;
      CREATE UNIQUE INDEX bl_allocations_reservation_226_uq
        ON public.bon_livraison_ligne_allocations(reservation_id) WHERE reservation_id IS NOT NULL`);
    try {
      await releaseFixtureReceipt(harnessPool, 3);
      await scanDeparture(1);
      const first=await deliveryRepository.repoCreateLivraisonFromReservations({
        body:{items:[{reservation_id:ids.reservation,qty:1}]},user_id:7,idempotency_key:"partial1124-prepare-one",
      });
      await shipPartialFixture(harnessPool,first.id,"partial1124-ship-one");
      const historical=await harnessPool.query("SELECT * FROM public.bon_livraison_ligne_allocations ORDER BY id");
      const args={body:{items:[{reservation_id:ids.reservation,qty:2}]},user_id:7,idempotency_key:"partial1124-prepare-two"};
      await expect(deliveryRepository.repoCreateLivraisonFromReservations(args))
        .rejects.toMatchObject({ status: 409, code: "LOT_VERIFICATION_REQUIRED" });
      await scanDeparture(2);
      // Reproduce the real obsolete production constraint and transactional rollback.
      await expect(deliveryRepository.repoCreateLivraisonFromReservations(args)).rejects.toMatchObject({code:"23505",constraint:"bl_allocations_reservation_226_uq"});
      expect((await harnessPool.query("SELECT qty_prepared::float8 AS prepared,qty_consumed::float8 AS consumed FROM public.stock_reservations")).rows).toEqual([{prepared:0,consumed:1}]);
      expect((await harnessPool.query("SELECT qty_total::float8 AS total,qty_reserved::float8 AS reserved FROM public.stock_levels")).rows).toEqual([{total:2,reserved:2}]);
      expect(countValue((await harnessPool.query<{count:string}>("SELECT count(*)::text AS count FROM public.bon_livraison")).rows[0])).toBe(1);
      await applyPartialDeliveryScope(harnessPool);
      await applyPartialDeliveryScope(harnessPool); // Deployment retries are harmless.
      expect((await harnessPool.query("SELECT * FROM public.bon_livraison_ligne_allocations ORDER BY id")).rows).toEqual(historical.rows);
      const second=await deliveryRepository.repoCreateLivraisonFromReservations(args);
      const replay=await deliveryRepository.repoCreateLivraisonFromReservations(args);
      expect(replay.id).toBe(second.id);
      expect(replay.idempotent_replay).toBe(true);
      await shipPartialFixture(harnessPool,second.id,"partial1124-ship-two");
      expect((await harnessPool.query("SELECT qty_reserved::float8 AS reserved,qty_consumed::float8 AS consumed,qty_prepared::float8 AS prepared,status FROM public.stock_reservations")).rows).toEqual([{reserved:3,consumed:3,prepared:0,status:"CONSUMED"}]);
      expect((await harnessPool.query("SELECT qty_total::float8 AS total,qty_reserved::float8 AS reserved FROM public.stock_levels")).rows).toEqual([{total:0,reserved:0}]);
      expect((await harnessPool.query("SELECT quantite::float8 AS quantity,qty_consumed::float8 AS consumed FROM public.bon_livraison_ligne_allocations ORDER BY quantite")).rows).toEqual([{quantity:1,consumed:1},{quantity:2,consumed:2}]);
      expect((await harnessPool.query("SELECT qty::float8 AS quantity,status FROM public.stock_movements ORDER BY qty")).rows).toEqual([{quantity:1,status:"POSTED"},{quantity:2,status:"POSTED"}]);
      expect((await harnessPool.query("SELECT quantity::float8 AS quantity,due_date_at_shipment::text AS due_date FROM public.delivery_promise_shipments ORDER BY quantity")).rows).toEqual([{quantity:1,due_date:"2026-09-01"},{quantity:2,due_date:"2026-09-01"}]);
      expect((await harnessPool.query("SELECT * FROM public.bon_livraison_ligne_allocations WHERE id=$1",[historical.rows[0].id])).rows).toEqual(historical.rows);
      expect((await harnessPool.query("SELECT qty_reserved::float8 AS reserved,qty_delivered::float8 AS delivered,qty_remaining::float8 AS remaining FROM public.commande_ligne_affaire_allocation WHERE id=900")).rows).toEqual([{reserved:0,delivered:3,remaining:0}]);
      const db=await harnessPool.connect();
      try {
        await expect(db.query(readFileSync(repoPath("db/patches/support/20261010_partial_delivery_reservation_scope_1124.rollback.sql"),"utf8"))).rejects.toThrow("Cannot restore global reservation uniqueness");
      } finally {await db.query("ROLLBACK");db.release();}
      await harnessPool.query(readFileSync(repoPath("db/patches/support/20261010_partial_delivery_reservation_scope_1124.verify.sql"),"utf8"));
    } finally {await applyPartialDeliveryScope(harnessPool);}
  });

  it("rejects duplicate reservation requests and duplicate allocations within a delivery line (#1124)", async () => {
    if (!harnessPool) throw new Error("Integration pool was not initialized");
    await seedDeliveryScenario(harnessPool);
    await expect(deliveryRepository.repoCreateLivraisonFromReservations({
      body:{items:[{reservation_id:ids.reservation,qty:1},{reservation_id:ids.reservation,qty:1}]},user_id:7,idempotency_key:"partial1124-duplicate-request",
    })).rejects.toMatchObject({code:"DUPLICATE_RESERVATION"});
    expect(countValue((await harnessPool.query<{count:string}>("SELECT count(*)::text AS count FROM public.bon_livraison")).rows[0])).toBe(0);
    await scanDeparture(1);
    await deliveryRepository.repoCreateLivraisonFromReservations({
      body:{items:[{reservation_id:ids.reservation,qty:1}]},user_id:7,idempotency_key:"partial1124-duplicate-allocation",
    });
    await expect(harnessPool.query(`INSERT INTO public.bon_livraison_ligne_allocations
      (bon_livraison_ligne_id,article_id,quantite,reservation_id)
      SELECT bon_livraison_ligne_id,article_id,quantite,reservation_id FROM public.bon_livraison_ligne_allocations`))
      .rejects.toMatchObject({code:"23505",constraint:"bl_allocations_line_reservation_1124_uq"});
    expect(countValue((await harnessPool.query<{count:string}>("SELECT count(*)::text AS count FROM public.bon_livraison_ligne_allocations")).rows[0])).toBe(1);
  });

  it("allows a guarded schema rollback before any partial delivery history exists (#1124)", async () => {
    if (!harnessPool) throw new Error("Integration pool was not initialized");
    await seedDeliveryScenario(harnessPool);
    await scanDeparture(1);
    await deliveryRepository.repoCreateLivraisonFromReservations({
      body:{items:[{reservation_id:ids.reservation,qty:1}]},user_id:7,idempotency_key:"partial1124-before-history",
    });
    const historical=await harnessPool.query("SELECT * FROM public.bon_livraison_ligne_allocations");
    await harnessPool.query(readFileSync(repoPath("db/patches/support/20261010_partial_delivery_reservation_scope_1124.rollback.sql"),"utf8"));
    expect((await harnessPool.query("SELECT to_regclass('public.bl_allocations_reservation_226_uq')::text AS old_index")).rows).toEqual([{old_index:"bl_allocations_reservation_226_uq"}]);
    expect((await harnessPool.query("SELECT * FROM public.bon_livraison_ligne_allocations")).rows).toEqual(historical.rows);
    await applyPartialDeliveryScope(harnessPool);
  });

  it("keeps legacy exact reservation policy when a cart allocation is smaller", async () => {
    if (!harnessPool) throw new Error("Integration pool was not initialized");
    await seedDeliveryScenario(harnessPool);
    await scanDeparture(5);
    const preparation = await deliveryRepository.repoCreateLivraisonFromReservations({
      body: {items:[{reservation_id:ids.reservation,qty:5}]}, user_id:7,
      idempotency_key:"delivery-prepare-legacy-exact-check",
    });
    const db = await harnessPool.connect();
    try {
      await db.query("BEGIN");
      await db.query("UPDATE public.bon_livraison SET statut='DRAFT' WHERE id=$1",[preparation.id]);
      await expect(shipmentRepository.prepareLivraisonInTransaction(db,preparation.id,7)).rejects.toMatchObject({
        code:"DELIVERY_PREPARATION_BLOCKED",
        details:{blockers:expect.arrayContaining([expect.objectContaining({code:"RESERVATION_QUANTITY_MISMATCH"})])},
      });
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
    expect((await harnessPool.query("SELECT qty_total::float8 AS total,qty_reserved::float8 AS reserved FROM public.stock_levels")).rows).toEqual([{total:10,reserved:10}]);
  });

  it("rolls back stock when promise capture refuses the reservation-cart shipment", async () => {
    if (!harnessPool) throw new Error("Integration pool was not initialized");
    await seedDeliveryScenario(harnessPool);
    await scanDeparture(5);
    const preparation = await deliveryRepository.repoCreateLivraisonFromReservations({
      body: { items: [{ reservation_id: ids.reservation, qty: 5 }] }, user_id: 7,
      idempotency_key: "delivery-promise-rollback-prepare",
    });

    await harnessPool.query(`WITH root AS (INSERT INTO public.delivery_promise_roots(allocation_id) VALUES(900) RETURNING id)
      INSERT INTO public.delivery_promise_parts(root_id,quantity,due_date) SELECT id,1,'2026-09-01' FROM root`);
    await releaseFixtureReceipt(harnessPool, 10);
    const preview = await prepareFixturePack(harnessPool, preparation.id);
    await expect(deliveryRepository.repoShipLivraison({ bon_livraison_id: preparation.id,
      body: { expected_shipping_version: preview.shipping_version, preview_hash: preview.preview_hash },
      user_id: 7, idempotency_key: "delivery-promise-rollback-ship",
    })).rejects.toMatchObject({ code: "PROMISE_SHIPMENT_EXCEEDS_ORDER" });
    expect((await harnessPool.query("SELECT qty_total::float8 AS total,qty_reserved::float8 AS reserved FROM public.stock_levels")).rows).toEqual([{ total: 10, reserved: 10 }]);
    expect((await harnessPool.query("SELECT qty_delivered::float8 AS delivered FROM public.commande_ligne_affaire_allocation")).rows).toEqual([{ delivered: 0 }]);
    expect((await harnessPool.query("SELECT statut FROM public.bon_livraison")).rows).toEqual([{ statut: "READY" }]);
    for (const table of ["stock_movements", "bon_livraison_ship_receipts", "delivery_outbox", "delivery_promise_shipments"]) {
      expect(countValue((await harnessPool.query<{ count: string }>(`SELECT count(*)::text AS count FROM public.${table}`)).rows[0])).toBe(0);
    }
  });

  it('R73-003 keeps the order reservation after cancelling a partial BL and requires a fresh lot scan',async()=>{
    const db=harnessPool!; await seedRecovery(db);
    const recovered=await recoverCurrent('cancel-partial-restore');
    const reservation=recovered.reservation_ids[0];
    const request={items:[{reservation_id:reservation,qty:1}]};
    await scanDeparture(1,reservation);
    const bl=await deliveryRepository.repoCreateLivraisonFromReservations({body:request,user_id:7,idempotency_key:'cancel-partial-create'});
    await deliveryRepository.repoUpdateLivraisonStatus(bl.id,'CANCELLED',7,{commentaire:'Préparation partielle à reprendre'});
    expect((await db.query('SELECT qty_reserved::float8 AS reserved,qty_prepared::float8 AS prepared,status FROM public.stock_reservations WHERE id=$1',[reservation])).rows).toEqual([{reserved:3,prepared:0,status:'ACTIVE'}]);
    for (const table of ['stock_levels','stock_batches','commande_ligne_affaire_allocation']) {
      expect((await db.query('SELECT qty_reserved::float8 AS reserved FROM public.'+table)).rows).toEqual([{reserved:3}]);
    }
    expect((await db.query('SELECT verified_at IS NOT NULL AS traced FROM public.bon_livraison_ligne_allocations WHERE reservation_id=$1',[reservation])).rows).toEqual([{traced:true}]);
    await expect(deliveryRepository.repoCreateLivraisonFromReservations({body:request,user_id:7,idempotency_key:'cancel-partial-stale'}))
      .rejects.toMatchObject({code:'LOT_VERIFICATION_REQUIRED'});
    await scanDeparture(1,reservation);
    const next=await deliveryRepository.repoCreateLivraisonFromReservations({body:request,user_id:7,idempotency_key:'cancel-partial-fresh'});
    expect(next.id).not.toBe(bl.id);
    await shipPartialFixture(db,next.id,'cancel-partial-shipment');
    expect((await db.query('SELECT qty_total::float8 AS total,qty_reserved::float8 AS reserved FROM public.stock_batches')).rows).toEqual([{total:2,reserved:2}]);
  });

  it('#OBS071 can cancel the unshipped remainder after an earlier partial shipment',async()=>{
    const db=harnessPool!;await seedRecovery(db);
    const recovered=await recoverCurrent('partial-cancel-recover');
    const reservation=recovered.reservation_ids[0];
    // This fixture records the physical lot verification before asking the
    // canonical cart to prepare a BL; cancellation is the behavior under test.


    await scanDeparture(1, reservation);
    const first=await deliveryRepository.repoCreateLivraisonFromReservations({body:{items:[{reservation_id:reservation,qty:1}]},user_id:7,idempotency_key:'partial-cancel-first'});
    await shipPartialFixture(db,first.id,'partial-cancel-first-ship');
    await scanDeparture(2, reservation);
    const second=await deliveryRepository.repoCreateLivraisonFromReservations({body:{items:[{reservation_id:reservation,qty:2}]},user_id:7,idempotency_key:'partial-cancel-remainder'});
    await expect(deliveryRepository.repoUpdateLivraisonStatus(second.id,'CANCELLED',7,{commentaire:'Reste annulé après expédition partielle'})).resolves.toMatchObject({statut:'CANCELLED'});
    expect((await db.query('SELECT qty_total::float8 AS total,qty_reserved::float8 AS reserved FROM public.stock_levels')).rows).toEqual([{total:2,reserved:0}]);
    expect((await db.query('SELECT qty_total::float8 AS total,qty_reserved::float8 AS reserved FROM public.stock_batches')).rows).toEqual([{total:2,reserved:0}]);
    expect((await db.query('SELECT qty_consumed::float8 AS consumed,qty_prepared::float8 AS prepared,status FROM public.stock_reservations WHERE id=$1',[reservation])).rows).toEqual([{consumed:1,prepared:0,status:'RELEASED'}]);
    expect((await db.query('SELECT statut FROM public.bon_livraison WHERE id=$1',[first.id])).rows).toEqual([{statut:'SHIPPED'}]);
    expect((await db.query('SELECT qty_delivered::float8 AS delivered FROM public.commande_ligne_affaire_allocation')).rows).toEqual([{delivered:1}]);
    const preview=await recoveryRepository.repoPreviewDeliveryStockRecovery(900);
    expect(preview).toMatchObject({shipped_qty:1,uncovered_qty:2,reservable_qty:2});
    expect((await db.query('SELECT qty_reserved::float8 AS reserved,qty_to_produce::float8 AS missing,qty_remaining::float8 AS remaining FROM public.commande_ligne_affaire_allocation')).rows).toEqual([{reserved:0,missing:2,remaining:2}]);
    await deliveryRepository.repoUpdateLivraisonStatus(second.id,'CANCELLED',7,{commentaire:'Rejeu de l’annulation'});
    expect((await db.query('SELECT qty_reserved::float8 AS reserved FROM public.stock_levels')).rows).toEqual([{reserved:0}]);
    expect((await db.query('SELECT count(*)::int AS count FROM public.stock_movements')).rows[0].count).toBe(1);
    const renewed=await recoverCurrent('partial-cancel-recovered-rest');
    expect(renewed.reserved_qty).toBe(2);
    expect((await recoveryRepository.repoPreviewDeliveryStockRecovery(900)).uncovered_qty).toBe(0);
    expect((await db.query('SELECT qty_delivered::float8 AS delivered FROM public.commande_ligne_affaire_allocation')).rows).toEqual([{delivered:1}]);
  });
  it.each(['lot','allocation'] as const)('#OBS071 returns a retryable conflict when a writer holds the %s',async(kind)=>{
    const db=harnessPool!;await seedRecovery(db);
    const recovered=await recoverCurrent('cancel-lock-'+kind),reservation=recovered.reservation_ids[0];


    await scanDeparture(2, reservation);
    const delivery=await deliveryRepository.repoCreateLivraisonFromReservations({body:{items:[{reservation_id:reservation,qty:2}]},user_id:7,idempotency_key:'cancel-held-'+kind});
    const writer=await db.connect();
    try {
      await writer.query('BEGIN');
      if(kind==='lot')await writer.query('SELECT id FROM public.lots WHERE id=$1::uuid FOR UPDATE',[ids.lot]);
      else await writer.query('SELECT id FROM public.commande_ligne_affaire_allocation WHERE id=900 FOR UPDATE');
      await expect(deliveryRepository.repoUpdateLivraisonStatus(delivery.id,'CANCELLED',7,{commentaire:'Annulation concurrente'})).rejects.toMatchObject({status:409,code:'DELIVERY_RESERVATION_BUSY'});
    }finally{await writer.query('ROLLBACK');writer.release();}
    expect((await db.query('SELECT qty_reserved::float8 AS reserved FROM public.stock_levels')).rows).toEqual([{reserved:3}]);
    expect((await db.query('SELECT qty_prepared::float8 AS prepared,status FROM public.stock_reservations WHERE id=$1',[reservation])).rows).toEqual([{prepared:2,status:'ACTIVE'}]);
    expect((await db.query('SELECT statut FROM public.bon_livraison WHERE id=$1',[delivery.id])).rows).toEqual([{statut:'READY'}]);
    await deliveryRepository.repoUpdateLivraisonStatus(delivery.id,'CANCELLED',7,{commentaire:'Nouvelle tentative après libération du verrou'});
    // Only 2 of the 3 pieces were prepared. Keep the order covered on retry.
    expect((await db.query('SELECT qty_reserved::float8 AS reserved FROM public.stock_levels')).rows).toEqual([{reserved:3}]);
    expect((await db.query('SELECT qty_prepared::float8 AS prepared,status FROM public.stock_reservations WHERE id=$1',[reservation])).rows).toEqual([{prepared:0,status:'ACTIVE'}]);
  });
  it('#OBS071 preserves a reservation shared by another historically prepared BL',async()=>{
    const db=harnessPool!;await seedRecovery(db);
    const recovered=await recoverCurrent('cancel-shared'),reservation=recovered.reservation_ids[0];


    await scanDeparture(2, reservation);
    const delivery=await deliveryRepository.repoCreateLivraisonFromReservations({body:{items:[{reservation_id:reservation,qty:2}]},user_id:7,idempotency_key:'cancel-shared-first'});
    // Simulate an existing shared preparation, outside the modern one-cart
    // guard, to ensure cancellation cannot discard another document's stock.
    const other=(await db.query(`INSERT INTO public.bon_livraison(numero,client_id,statut) VALUES('BL-HIST-SHARED',$1,'DRAFT') RETURNING id`,[ids.client])).rows[0].id;
    const line=(await db.query(`INSERT INTO public.bon_livraison_ligne(bon_livraison_id,ordre,designation,quantite) VALUES($1,1,'Historical preparation',1) RETURNING id`,[other])).rows[0].id;
    await db.query(`INSERT INTO public.bon_livraison_ligne_allocations(bon_livraison_ligne_id,article_id,quantite,reservation_id) VALUES($1,$2,1,$3)`,[line,ids.article,reservation]);
    await db.query('UPDATE public.stock_reservations SET qty_prepared=3 WHERE id=$1',[reservation]);
    await expect(deliveryRepository.repoUpdateLivraisonStatus(delivery.id,'CANCELLED',7,{commentaire:'Annulation du BL partagé'})).rejects.toMatchObject({status:409,code:'DELIVERY_RESERVATION_SHARED'});
    expect((await db.query('SELECT qty_reserved::float8 AS reserved FROM public.stock_levels')).rows).toEqual([{reserved:3}]);
    expect((await db.query('SELECT qty_prepared::float8 AS prepared,status FROM public.stock_reservations WHERE id=$1',[reservation])).rows).toEqual([{prepared:3,status:'ACTIVE'}]);
    expect((await db.query('SELECT statut FROM public.bon_livraison WHERE id=$1',[delivery.id])).rows).toEqual([{statut:'READY'}]);
  });
  it('#1123 recovers the same affair after a real cancellation, with replay and unchanged AR/history',async()=>{
    const db=harnessPool!;const cancelled=await seedRecovery(db);
    const preview=await recoveryRepository.repoPreviewDeliveryStockRecovery(900);
    expect(preview).toMatchObject({uncovered_qty:3,reservable_qty:3,shortage_qty:0,reserved_qty:0});
    const args={allocationId:900,previewHash:preview.preview_hash,reason:'Reprise de la réservation',idempotencyKey:'recovery-same-affair',audit:recoveryAudit};
    const first=await recoveryRepository.repoReserveDeliveryStockRecovery(args),replay=await recoveryRepository.repoReserveDeliveryStockRecovery(args);
    expect(first.reserved_qty).toBe(3);expect(replay.idempotent_replay).toBe(true);expect(replay.reservation_ids).toEqual(first.reservation_ids);
    expect((await db.query('SELECT status,qty_consumed::float8 AS consumed FROM public.stock_reservations WHERE id=$1',[ids.reservation])).rows).toEqual([{status:'RELEASED',consumed:0}]);
    expect((await db.query('SELECT statut FROM public.bon_livraison WHERE id=$1',[cancelled.id])).rows).toEqual([{statut:'CANCELLED'}]);
    expect((await db.query('SELECT qty_reserved::float8 AS reserved,qty_remaining::float8 AS remaining,qty_to_produce::float8 AS missing FROM public.commande_ligne_affaire_allocation')).rows).toEqual([{reserved:3,remaining:3,missing:0}]);
    for(const table of ['affaire','commande_client','commande_ligne_affaire_allocation','old_stock_document_references','stock_command_receipts'])expect(Number((await db.query('SELECT count(*)::int AS count FROM public.'+table)).rows[0].count)).toBe(1);
    expect((await db.query('SELECT count(*)::int AS count FROM public.ordres_fabrication')).rows[0].count).toBe(0);
    expect((await db.query('SELECT count(*)::int AS count FROM public.stock_movements')).rows[0].count).toBe(0);
    expect((await db.query('SELECT due_date::text FROM public.delivery_promise_parts')).rows).toEqual([{due_date:'2026-09-01'}]);
    expect((await recoveryRepository.repoPreviewDeliveryStockRecovery(900)).uncovered_qty).toBe(0);
  });
  it('#1123 rejects stale stock and reused keys without changing balances',async()=>{
    const db=harnessPool!;await seedRecovery(db);const p=await recoveryRepository.repoPreviewDeliveryStockRecovery(900);
    await db.query('UPDATE public.stock_batches SET qty_total=2');
    const args={allocationId:900,previewHash:p.preview_hash,reason:'Reprise',idempotencyKey:'recovery-stale-key',audit:recoveryAudit};
    await expect(recoveryRepository.repoReserveDeliveryStockRecovery(args)).rejects.toMatchObject({code:'DELIVERY_STOCK_PREVIEW_CHANGED',status:409});
    const result=await recoverCurrent('recovery-fresh-key');expect(result.reserved_qty).toBe(2);expect(result.shortage_qty).toBe(1);
    await expect(recoveryRepository.repoReserveDeliveryStockRecovery({...args,idempotencyKey:'recovery-fresh-key'})).rejects.toMatchObject({code:'IDEMPOTENCY_KEY_REUSED'});
    expect((await db.query('SELECT qty_total::float8 AS total,qty_reserved::float8 AS reserved FROM public.stock_batches')).rows).toEqual([{total:2,reserved:2}]);
  });
  it('#1123 prevents concurrent excess and duplicate confirmations',async()=>{
    const db=harnessPool!;await seedRecovery(db);const p=await recoveryRepository.repoPreviewDeliveryStockRecovery(900);
    const command=(key:string)=>recoveryRepository.repoReserveDeliveryStockRecovery({allocationId:900,previewHash:p.preview_hash,reason:'Reprise',idempotencyKey:key,audit:recoveryAudit});
    const result=await Promise.allSettled([command('recovery-race-A'),command('recovery-race-B')]);
    expect(result.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    expect((await db.query("SELECT count(*)::int AS count FROM public.stock_reservations WHERE status='ACTIVE'")).rows[0].count).toBe(1);
    expect((await db.query('SELECT qty_reserved::float8 AS reserved FROM public.stock_levels')).rows).toEqual([{reserved:3}]);
  });
  it('#1123 excludes delivery/assembly zones, blocked OLD and missing historical documents',async()=>{
    const db=harnessPool!;await seedRecovery(db);
    for(const lane of ['DELIVERY','ASSEMBLY']){await db.query('UPDATE public.stock_lane_locations SET lane=$1',[lane]);expect((await recoveryRepository.repoPreviewDeliveryStockRecovery(900)).reservable_qty).toBe(0);}
    await db.query("UPDATE public.stock_lane_locations SET lane='FREE';UPDATE public.lots SET lot_status='BLOQUE'");
    expect((await recoveryRepository.repoPreviewDeliveryStockRecovery(900)).lots[0].blocker).toBeTruthy();
    await db.query("UPDATE public.lots SET lot_status='LIBERE';DELETE FROM public.old_stock_document_references");
    expect((await recoveryRepository.repoPreviewDeliveryStockRecovery(900)).reservable_qty).toBe(0);
    await expect(recoverCurrent('recovery-blocked')).rejects.toMatchObject({code:'DELIVERY_STOCK_NOT_AVAILABLE'});
  });
  it('#1123 rejects cross-client stock and incompatible technical version',async()=>{
    const db=harnessPool!;await seedRecovery(db);
    await db.query('UPDATE public.pieces_techniques SET client_id=$1',[ids.otherClient]);
    await expect(recoveryRepository.repoPreviewDeliveryStockRecovery(900)).rejects.toMatchObject({code:'DELIVERY_STOCK_CLIENT_MISMATCH'});
    await db.query('UPDATE public.pieces_techniques SET client_id=$1',[ids.client]);
    await db.query("UPDATE public.lots SET source_scope='NEW'");
    expect((await recoveryRepository.repoPreviewDeliveryStockRecovery(900)).lots[0].blocker).toBe('Indice ou version incompatible');
  });
  it('#1123 bounds NEW by actual quality release and keeps pending/revoked stock unavailable',async()=>{
    const db=harnessPool!;await seedRecovery(db);
    await db.query("UPDATE public.lots SET source_scope='NEW',piece_technique_version_id=$1",[ids.pieceTechnique]);
    expect((await recoveryRepository.repoPreviewDeliveryStockRecovery(900)).reservable_qty).toBe(0);
    await db.query("INSERT INTO public.quality_control(lot_id,source_type,source_id,qty_released,validation_date,verdict,status) VALUES($1::uuid,'LOT',$1::uuid::text,2,now(),'CONFORME','VALIDATED')",[ids.lot]);
    const preview=await recoveryRepository.repoPreviewDeliveryStockRecovery(900);expect(preview.reservable_qty).toBe(2);expect(preview.shortage_qty).toBe(1);
    await db.query('UPDATE public.quality_control SET validation_date=NULL');
    await expect(recoveryRepository.repoReserveDeliveryStockRecovery({allocationId:900,previewHash:preview.preview_hash,reason:'Reprise',idempotencyKey:'recovery-revoked',audit:recoveryAudit})).rejects.toMatchObject({code:'DELIVERY_STOCK_PREVIEW_CHANGED'});
    expect((await db.query('SELECT qty_reserved::float8 AS reserved FROM public.stock_levels')).rows).toEqual([{reserved:0}]);
    await db.query('UPDATE public.quality_control SET validation_date=now()');
    const reserved=await recoverCurrent('recovery-quality-2');expect(reserved.reserved_qty).toBe(2);
    expect((await recoveryRepository.repoPreviewDeliveryStockRecovery(900)).reservable_qty).toBe(0);
  });
  it('#1123 refuses cancelled orders and pending undisposed non-conformities',async()=>{
    const db=harnessPool!;await seedRecovery(db);
    await db.query("INSERT INTO public.commande_historique(commande_id,nouveau_statut,date_action) VALUES(42,'ANNULE','2026-10-11T01:00:00Z')");
    await expect(recoveryRepository.repoPreviewDeliveryStockRecovery(900)).rejects.toMatchObject({code:'DELIVERY_ALLOCATION_UNAVAILABLE'});
    await db.query("INSERT INTO public.commande_historique(commande_id,nouveau_statut,date_action) VALUES(42,'PRET_LIVRAISON','2026-10-11T01:00:01Z')");
    await db.query("UPDATE public.lots SET source_scope='NEW',piece_technique_version_id=$1",[ids.pieceTechnique]);
    await db.query("INSERT INTO public.quality_control(lot_id,qty_released,validation_date,verdict) VALUES($1,3,now(),'CONFORME')",[ids.lot]);
    await db.query("INSERT INTO public.non_conformity(id,lot_id,status) VALUES(gen_random_uuid(),$1,'OPEN')",[ids.lot]);
    const preview=await recoveryRepository.repoPreviewDeliveryStockRecovery(900);
    expect(preview.reservable_qty).toBe(0);expect(preview.lots[0].blocker).toMatch(/non.conformité/i);
  });

describe("#OBS070 delivery quantity projections on isolated PostgreSQL", () => {
  // The suite above establishes and resets this guarded disposable database.
  beforeEach(async () => {
    if (!harnessPool) throw new Error("Integration pool was not initialized");
    await seedDeliveryScenario(harnessPool);
    await harnessPool.query("UPDATE public.commande_ligne_affaire_allocation SET qty_ordered=3,qty_delivered=1,qty_remaining=0 WHERE id=900");
  });

  async function prepare(status:string,quantities:number[]=[1]) {
    const db=harnessPool!;
    const delivery=(await db.query("INSERT INTO public.bon_livraison(numero,client_id,statut) VALUES('BL-QUANTITY-FIXTURE',$1,$2) RETURNING id",[ids.client,status])).rows[0].id as string;
    for(const [index,qty] of quantities.entries()) {
      const line=(await db.query("INSERT INTO public.bon_livraison_ligne(bon_livraison_id,ordre,designation,quantite) VALUES($1,$2,'Projection de lot',$3) RETURNING id",[delivery,index+1,qty])).rows[0].id;
      await db.query("INSERT INTO public.bon_livraison_ligne_allocations(bon_livraison_ligne_id,article_id,quantite,commande_ligne_affaire_allocation_id) VALUES($1,$2,$3,900)",[line,ids.article,qty]);
    }
    return delivery;
  }
  async function read(deliveryId:string) {
    return (await harnessPool!.query(`SELECT (${deliveryRemainderQuantitySql})::float8 AS remaining
      FROM public.bon_livraison_ligne_allocations a
      JOIN public.bon_livraison_ligne line ON line.id=a.bon_livraison_ligne_id
      JOIN public.bon_livraison delivery ON delivery.id=line.bon_livraison_id
      LEFT JOIN public.commande_ligne_affaire_allocation commande_allocation ON commande_allocation.id=a.commande_ligne_affaire_allocation_id
      WHERE delivery.id=$1 ORDER BY line.ordre`,[deliveryId])).rows;
  }
  it.each([['DRAFT',1],['READY',1],['SHIPPED',2],['DELIVERED',2],['CANCELLED',2]] as const)("#OBS070 computes %s from demand and actual delivery despite a zero cache",async(status,remaining)=>{
    const id=await prepare(status);expect(await read(id)).toEqual([{remaining}]);
    expect((await harnessPool!.query('SELECT qty_delivered::float8 AS delivered,qty_remaining::float8 AS cached FROM public.commande_ligne_affaire_allocation WHERE id=900')).rows).toEqual([{delivered:1,cached:0}]);
  });
  it("#OBS070 subtracts all lots on this BL once and excludes another BL",async()=>{
    await harnessPool!.query('UPDATE public.commande_ligne_affaire_allocation SET qty_ordered=8 WHERE id=900');
    const id=await prepare('READY',[3,2]);await prepare('READY',[1]);
    expect(await read(id)).toEqual([{remaining:2},{remaining:2}]);
  });
  it("#OBS070 keeps another order allocation separate on the same BL",async()=>{
    const id=await prepare('READY');const db=harnessPool!;
    await db.query("INSERT INTO public.commande_ligne_affaire_allocation(id,commande_id,commande_ligne_id,livraison_affaire_id,article_ref_id,qty_ordered) SELECT 901,commande_id,commande_ligne_id,livraison_affaire_id,article_ref_id,9 FROM public.commande_ligne_affaire_allocation WHERE id=900");
    const line=(await db.query("INSERT INTO public.bon_livraison_ligne(bon_livraison_id,ordre,designation,quantite) VALUES($1,2,'Autre demande',2) RETURNING id",[id])).rows[0].id;
    await db.query('INSERT INTO public.bon_livraison_ligne_allocations(bon_livraison_ligne_id,article_id,quantite,commande_ligne_affaire_allocation_id) VALUES($1,$2,2,901)',[line,ids.article]);
    expect(await read(id)).toEqual([{remaining:1},{remaining:7}]);
  });
  it("#OBS070 returns null for a delivery unbound to a command",async()=>{
    const id=await prepare('READY');await harnessPool!.query('UPDATE public.bon_livraison_ligne_allocations SET commande_ligne_affaire_allocation_id=NULL');
    expect(await read(id)).toEqual([{remaining:null}]);
  });
  it("#OBS070 shows zero only when the entire remaining demand is prepared",async()=>{
    const id=await prepare('READY',[2]);expect(await read(id)).toEqual([{remaining:0}]);
  });
  it.each([[3,1,0,2],[3,1,1,2],[3,3,0,0]])("#OBS070 excludes consumed %s/%s while retaining prepared %s",async(reserved,consumed,prepared,remaining)=>{
    await harnessPool!.query('UPDATE public.stock_reservations SET qty_reserved=$1,qty_consumed=$2,qty_prepared=$3',[reserved,consumed,prepared]);
    expect((await harnessPool!.query(`SELECT (${remainingReservedQuantitySql})::float8 AS remaining FROM public.stock_reservations r`)).rows).toEqual([{remaining}]);
  });
});

  it('#OBS074 reads the canonical append-only order history without a fictitious status column',async()=>{
    const db=harnessPool!;await seedRecovery(db);
    const columns=(await db.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='commande_client' AND column_name IN('statut','status')")).rows;
    expect(columns).toEqual([]);
    expect((await recoveryRepository.repoPreviewDeliveryStockRecovery(900)).reservable_qty).toBe(3);
    await db.query("INSERT INTO public.commande_historique(commande_id,nouveau_statut,date_action) VALUES(42,'ANNULE','2026-10-11T01:00:00Z'),(42,'PRET_LIVRAISON','2026-10-10T01:00:00Z')");
    await expect(recoveryRepository.repoPreviewDeliveryStockRecovery(900)).rejects.toMatchObject({status:409,code:'DELIVERY_ALLOCATION_UNAVAILABLE'});
    await db.query("INSERT INTO public.commande_historique(commande_id,nouveau_statut,date_action) VALUES(42,'PRET_LIVRAISON','2026-10-11T01:00:00Z')");
    const preview=await recoveryRepository.repoPreviewDeliveryStockRecovery(900);expect(preview.reservable_qty).toBe(3);
    await db.query("INSERT INTO public.commande_historique(commande_id,nouveau_statut,date_action) VALUES(42,'ANNULE','2026-10-11T01:00:01Z')");
    await expect(recoveryRepository.repoReserveDeliveryStockRecovery({allocationId:900,previewHash:preview.preview_hash,reason:'Reprise test',idempotencyKey:'history-cancelled-recovery',audit:recoveryAudit})).rejects.toMatchObject({status:409,code:'DELIVERY_ALLOCATION_UNAVAILABLE'});
    expect((await db.query('SELECT qty_reserved::float8 AS reserved FROM public.stock_levels')).rows).toEqual([{reserved:0}]);
  });

  it('posts a Quality SCRAP through its public disposition entry point and persists its audit record', async () => {
    const db = harnessPool!;
    await seedDeliveryScenario(db);
    await db.query('UPDATE public.stock_levels SET qty_total=10 WHERE id=$1::uuid', [ids.stockLevel]);
    await db.query('UPDATE public.stock_batches SET qty_total=10, qty_reserved=0, lot_id=$2::uuid WHERE id=$1::uuid', [ids.stockBatch, ids.lot]);
    await db.query("INSERT INTO public.non_conformity(id,lot_id,status,reference,created_by,updated_by) VALUES($1::uuid,$2::uuid,'OPEN','NC-U10-PG',7,7)", [ids.secondLot, ids.lot]);
    const result = await qualityRepository.repoCreateNonConformityDisposition({
      id: ids.secondLot,
      body: { disposition_type: 'SCRAP', qty: 2, unite: 'u', comment: 'Real PostgreSQL U10 Quality proof' },
      audit: recoveryAudit,
    });
    expect(result.stock_movement_id).toBeTruthy();
    expect((await db.query('SELECT movement_type,status,qty::float8 AS qty FROM public.stock_movements')).rows)
      .toEqual([{ movement_type: 'SCRAP', status: 'POSTED', qty: 2 }]);
    expect((await db.query("SELECT action,entity_type FROM public.erp_audit_logs WHERE action='qualite.non-conformities.dispositions.create'")).rows)
      .toEqual([{ action: 'qualite.non-conformities.dispositions.create', entity_type: 'non_conformity_dispositions' }]);
    const outbox = (await db.query(`SELECT aggregate_type,event_type,payload->'input'->>'event' AS wire_event,
      payload->'input'->'payload'->>'entityType' AS entity_type,payload->'input'->'payload'->>'entityId' AS entity_id
      FROM public.erp_outbox_events ORDER BY realtime_stream_ordinal`)).rows;
    expect(outbox).toEqual(expect.arrayContaining([
      expect.objectContaining({ aggregate_type: 'REALTIME', event_type: 'REALTIME.DISPATCH', wire_event: 'entity:changed', entity_type: 'NCR', entity_id: ids.secondLot }),
      expect.objectContaining({ aggregate_type: 'REALTIME', event_type: 'REALTIME.DISPATCH', wire_event: 'audit:new' }),
    ]));
  });

  it('rolls back the inserted Quality disposition when its requested unit is unknown', async () => {
    const db = harnessPool!;
    await seedDeliveryScenario(db);
    await db.query('UPDATE public.stock_levels SET qty_total=10 WHERE id=$1::uuid', [ids.stockLevel]);
    await db.query('UPDATE public.stock_batches SET qty_total=10, qty_reserved=0, lot_id=$2::uuid WHERE id=$1::uuid', [ids.stockBatch, ids.lot]);
    await db.query("INSERT INTO public.non_conformity(id,lot_id,status,reference,created_by,updated_by) VALUES($1::uuid,$2::uuid,'OPEN','NC-U10-UNIT-ROLLBACK',7,7)", [ids.secondLot, ids.lot]);

    await expect(qualityRepository.repoCreateNonConformityDisposition({
      id: ids.secondLot,
      body: { disposition_type: 'SCRAP', qty: 2, unite: 'unknown-u10', comment: 'Must roll back the already inserted disposition' },
      audit: recoveryAudit,
    })).rejects.toMatchObject({ status: 400, code: 'UNKNOWN_UNIT' });

    for (const table of ['non_conformity_dispositions', 'stock_movements', 'erp_audit_logs', 'erp_outbox_events']) {
      expect(countValue((await db.query<{ count: string }>(`SELECT count(*)::text AS count FROM public.${table}`)).rows[0])).toBe(0);
    }
  });

  it('rolls back the public OF receipt when its article no longer has a canonical unit', async () => {
    const db = harnessPool!;
    const { expectedOfUpdatedAt } = await seedReceiptScenario(db);
    await db.query("UPDATE public.articles SET unite='unknown-u10' WHERE id=$1::uuid", [ids.article]);
    await expect(receiptRepository.repoCreateOfReceipt({
      of_id: 101,
      body: {
        article_id: ids.article, qty_ok: 1, qty_scrap: 0, qty_rework: 0,
        location_id: ids.location, lot_mode: 'NEW', expected_of_updated_at: expectedOfUpdatedAt,
        quality_status: 'QUARANTAINE', commentaire: 'Unknown-unit rollback proof',
      },
      audit: recoveryAudit,
      idempotency_key: 'of-receipt-unknown-unit-rollback',
    })).rejects.toMatchObject({ status: 422, code: 'UNIT_NOT_FOUND' });

    for (const table of ['of_receipts', 'of_output_lots', 'stock_movements', 'lots', 'erp_audit_logs', 'erp_outbox_events']) {
      expect(countValue((await db.query<{ count: string }>(`SELECT count(*)::text AS count FROM public.${table}`)).rows[0])).toBe(0);
    }
  });

  it('executes all four caller-owned missing and unknown unit policies against PostgreSQL', async () => {
    const db = harnessPool!;
    await seedCommonLocation(db);
    await db.query("INSERT INTO public.articles(id,article_type,is_active,unite) VALUES($1::uuid,'PIECE_TECHNIQUE',true,'u')", [ids.article]);
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const callers = [
        { name: 'stock', resolve: stockRepository.resolveUnitIdForArticle },
        { name: 'delivery', resolve: deliveryRepository.resolveUnitIdForArticle },
        { name: 'quality', resolve: qualityRepository.resolveUnitIdForArticle },
        { name: 'production', resolve: receiptRepository.resolveUnitIdForArticle },
      ] as const;
      for (const caller of callers) {
        const resolved = await caller.resolve(client, ids.article, 'u');
        expect(typeof resolved === 'string' ? resolved : resolved.unit_id).toBe(ids.unit);
      }
      await client.query('UPDATE public.articles SET unite=NULL WHERE id=$1::uuid', [ids.article]);
      for (const caller of callers.filter(caller => caller.name !== 'production')) {
        const resolved = await caller.resolve(client, ids.article, null);
        expect(resolved).toBe(ids.unit);
        await expect(caller.resolve(client, ids.article, 'unknown-u10')).rejects.toMatchObject({ status: 400, code: 'UNKNOWN_UNIT' });
      }
      await expect(receiptRepository.resolveUnitIdForArticle(client, ids.article, null))
        .rejects.toMatchObject({ status: 422, code: 'UNIT_REQUIRED' });
      await expect(receiptRepository.resolveUnitIdForArticle(client, ids.article, 'unknown-u10'))
        .rejects.toMatchObject({ status: 422, code: 'UNIT_NOT_FOUND' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });


  it.each([
    { caseId: "native", quantities: [10], prepared: [0], total: 10, refuses: false },
    { caseId: "cart", quantities: [10], prepared: [10], total: 10, refuses: false },
    { caseId: "incomplete-hold", quantities: [10], prepared: [5], total: 10, refuses: true },
    { caseId: "decimal", quantities: [0.7, 0.1], prepared: [0.7, 0.1], total: 0.8, refuses: false },
  ])("ships V2 consumption $caseId with atomic counters and replay (#1369)", async ({ caseId, quantities, prepared, total, refuses }) => {
    if (!harnessPool) throw new Error("Harness pool not initialized");
    await seedDeliveryScenario(harnessPool);

    const quality = await import("../module/livraisons/repository/quality-release.repository");
    const operational = await import("../module/qualite/repository/quality-operational-gate.repository");
    const contract = await import("../module/livraisons/repository/delivery-contract-boundary.repository");
    const prepayment = await import("../module/livraisons/repository/delivery-prepayment-boundary.repository");
    const acknowledgements = await import("../module/livraisons/repository/delivery-customer-acknowledgement.repository");
    const promises = await import("../module/affaire/repository/delivery-promises.repository");
    const authoritative = await import("../shared/authoritative-documents/authoritative-document.service");
    const artifact = await import("../module/livraisons/services/delivery-authoritative-document");
    const fulfilment = await import("../module/commande-client/repository/commande-fulfillment.repository");
    const mocks = [
      vi.spyOn(quality, "repoGetDeliveryQualityRelease").mockResolvedValue({ state: "READY", preview_sha256: "pg-1369-quality", policy: { rules_sha256: "pg-1369-policy" }, derogation_ids: [], targets: [], reasons: [] } as never),
      vi.spyOn(operational, "assertOperationalLotQualityEligibility").mockImplementation(async ({ lotId, qty, purpose }) => ({
        purpose, already_committed_qty: qty, evaluated_at: new Date().toISOString(),
        target: {
          object_type: "LOT", object_id: lotId, label: null, qty_requested: qty, lot_status: "LIBERE",
          qty_released: qty, qty_consumed: 0, qty_held: 0, open_nc_without_disposition: 0,
          pending_mandatory_controls: 0, derogation: null,
        },
        evidence: { control_ids: [], release_decision_ids: [], derogation_ids: [] },
      })),
      vi.spyOn(contract, "readDeliveryContractBoundary").mockResolvedValue({ blocker: null, groupKey: null } as never),
      vi.spyOn(prepayment, "lockDeliveryPrepaymentRead").mockResolvedValue(undefined),
      vi.spyOn(prepayment, "lockDeliveryPrepaymentSources").mockResolvedValue(undefined),
      vi.spyOn(prepayment, "readDeliveryPrepaymentBoundary").mockResolvedValue({ blockers: [] } as never),
      vi.spyOn(acknowledgements, "readDeliveryCustomerAcknowledgementSources").mockResolvedValue([]),
      vi.spyOn(acknowledgements, "hasMissingCustomerAcknowledgement").mockReturnValue(false),
      vi.spyOn(promises, "captureShipmentPromises").mockResolvedValue(undefined),
      vi.spyOn(authoritative, "queueCreationPdfArchive").mockResolvedValue({ id: "pg-1369-authoritative", snapshotSha256: "pg-1369-authoritative-sha" } as never),
      vi.spyOn(artifact, "buildShippedDeliveryArtifactInput").mockResolvedValue({} as never),
      vi.spyOn(fulfilment, "syncCommandesAfterShipment").mockResolvedValue(undefined),
    ];
    try {
      expect((await harnessPool.query(`SELECT qty_consumed::float8 AS consumed,qty_prepared::float8 AS prepared,status FROM public.stock_reservations WHERE id=$1`, [ids.reservation])).rows)
        .toEqual([{ consumed: 0, prepared: 0, status: "ACTIVE" }]);
      await harnessPool.query("UPDATE public.stock_levels SET qty_total=$1,qty_reserved=$1", [total]);
      await harnessPool.query("UPDATE public.stock_batches SET qty_total=$1,qty_reserved=$1", [total]);
      await harnessPool.query("UPDATE public.commande_ligne_affaire_allocation SET qty_ordered=$1,qty_reserved=$1,qty_remaining=$1 WHERE id=900", [total]);
      await harnessPool.query("UPDATE public.stock_reservations SET qty_reserved=$2,qty_prepared=$3 WHERE id=$1", [ids.reservation, quantities[0], prepared[0]]);
      const reservationIds = [ids.reservation, ids.secondReservation];
      const lotIds = [ids.lot, ids.secondLot];
      const batchIds = [ids.stockBatch, ids.secondStockBatch];
      if (quantities.length === 2) {
        await harnessPool.query("UPDATE public.stock_batches SET qty_total=$1,qty_reserved=$1,lot_id=$2::uuid WHERE id=$3::uuid", [quantities[0], ids.lot, ids.stockBatch]);
        await harnessPool.query(`INSERT INTO public.lots(id,article_id,lot_code,lot_status,source_scope)
          VALUES($1::uuid,$2::uuid,'LOT-INT-002','LIBERE','NEW')`, [ids.secondLot, ids.article]);
        await harnessPool.query(`INSERT INTO public.stock_batches(id,stock_level_id,batch_code,qty_total,qty_reserved,lot_id)
          VALUES($1::uuid,$2::uuid,'LOT-INT-002',$3,$3,$4::uuid)`, [ids.secondStockBatch, ids.stockLevel, quantities[1], ids.secondLot]);
        await harnessPool.query(`INSERT INTO public.stock_reservations(
          id,article_id,location_id,qty_reserved,qty_prepared,source_type,source_id,status,
          commande_ligne_affaire_allocation_id,livraison_affaire_id,lot_id,stock_level_id,stock_batch_id,source_scope,created_by,updated_by
        ) SELECT $2::uuid,article_id,location_id,$3,$4,source_type,source_id,status,
          commande_ligne_affaire_allocation_id,livraison_affaire_id,$5::uuid,stock_level_id,$6::uuid,source_scope,created_by,updated_by
          FROM public.stock_reservations WHERE id=$1::uuid`, [ids.reservation, ids.secondReservation, quantities[1], prepared[1], ids.secondLot, ids.secondStockBatch]);
      }
      const delivery = await harnessPool.query<{ id: string }>(`INSERT INTO public.bon_livraison(
        numero,client_id,commande_id,adresse_livraison_id,statut,created_by,updated_by
      ) VALUES('BL-V2-1369',$1::uuid,42,$2::uuid,'READY',7,7) RETURNING id::text AS id`, [ids.client, ids.deliveryAddress]);
      const deliveryId = delivery.rows[0]?.id;
      if (!deliveryId) throw new Error("Missing V2 delivery fixture");
      const line = await harnessPool.query<{ id: string }>(`INSERT INTO public.bon_livraison_ligne(
        bon_livraison_id,ordre,designation,code_piece,quantite,unite,commande_ligne_id,created_by,updated_by
      ) VALUES($1::uuid,1,'Pièce intégration','PT-INT',$2,'u',43,7,7) RETURNING id::text AS id`, [deliveryId, total]);
      const lineId = line.rows[0]?.id;
      if (!lineId) throw new Error("Missing V2 delivery line fixture");
      for (const [index, quantity] of quantities.entries()) {
        const allocation = await harnessPool.query<{ id: string }>(`INSERT INTO public.bon_livraison_ligne_allocations(
        bon_livraison_ligne_id,article_id,lot_id,quantite,unite,reservation_id,magasin_id,emplacement_id,location_id,stock_level_id,stock_batch_id,commande_ligne_affaire_allocation_id,verified_at,verified_by,verification_snapshot,created_by,updated_by
        ) VALUES($1::uuid,$2::uuid,$3::uuid,$9,'u',$4::uuid,$5::uuid,1,$6::uuid,$7::uuid,$8::uuid,900,now(),7,'{}'::jsonb,7,7) RETURNING id::text AS id`, [lineId, ids.article, lotIds[index], reservationIds[index], ids.magasin, ids.location, ids.stockLevel, batchIds[index], quantity]);
        const allocationId = allocation.rows[0]?.id;
        if (!allocationId) throw new Error("Missing V2 allocation fixture");
        await harnessPool.query(`INSERT INTO public.bon_livraison_event_log(bon_livraison_id,event_type,new_values,user_id)
          VALUES($1::uuid,'PICK_CONFIRMED',jsonb_build_object('allocation_id',$2::text),7)`, [deliveryId, allocationId]);
      }
      await harnessPool.query(`INSERT INTO public.bon_livraison_pack_versions(
        bon_livraison_id,version,status,checksum_sha256,quality_release_state,quality_release_preview_sha256,quality_policy_sha256
      ) VALUES($1,1,'GENERATED','pg-1369-pack','READY','pg-1369-quality','pg-1369-policy')`, [deliveryId]);
      const preview = await shipmentRepository.repoGetLivraisonShipmentPreview(deliveryId);
      if (!preview) throw new Error("Missing shipment preview");
      expect(preview.can_ship).toBe(true);
      const body = { expected_version: preview.row_version, preview_hash: preview.preview_hash };
      if (refuses) {
        await expect(shipmentRepository.repoShipLivraison(deliveryId, body, 7, `v2-1369-${caseId}`))
          .rejects.toMatchObject({ status: 409, code: "RESERVATION_CONSUME_FAILED" });
      } else {
        const first = await shipmentRepository.repoShipLivraison(deliveryId, body, 7, `v2-1369-${caseId}`);
        const replay = await shipmentRepository.repoShipLivraison(deliveryId, body, 7, `v2-1369-${caseId}`);
        expect(replay).toMatchObject({ idempotent_replay: true, stock_movement_ids: first.stock_movement_ids });
      }
      expect((await harnessPool.query(`SELECT qty_consumed::float8 AS consumed,qty_prepared::float8 AS prepared,status FROM public.stock_reservations ORDER BY id`)).rows)
        .toEqual(quantities.map((quantity, index) => ({ consumed: refuses ? 0 : quantity, prepared: refuses ? prepared[index] : 0, status: refuses ? "ACTIVE" : "CONSUMED" })));
      expect((await harnessPool.query(`SELECT qty_consumed::float8 AS consumed FROM public.bon_livraison_ligne_allocations ORDER BY quantite`)).rows)
        .toEqual([...quantities].sort((a, b) => a - b).map(quantity => ({ consumed: refuses ? 0 : quantity })));
      expect((await harnessPool.query(`SELECT qty_delivered::float8 AS delivered,qty_reserved::float8 AS reserved,qty_remaining::float8 AS remaining,delivery_status FROM public.commande_ligne_affaire_allocation WHERE id=900`)).rows)
        .toEqual([{ delivered: refuses ? 0 : total, reserved: refuses ? total : 0, remaining: refuses ? total : 0, delivery_status: refuses ? "A_PREPARER" : "LIVREE" }]);
      expect((await harnessPool.query(`SELECT qty_total::float8 AS total,qty_reserved::float8 AS reserved FROM public.stock_levels WHERE id=$1`, [ids.stockLevel])).rows)
        .toEqual([{ total: refuses ? total : 0, reserved: refuses ? total : 0 }]);
      expect((await harnessPool.query(`SELECT qty_total::float8 AS total,qty_reserved::float8 AS reserved FROM public.stock_batches ORDER BY id`)).rows)
        .toEqual(quantities.map(quantity => ({ total: refuses ? quantity : 0, reserved: refuses ? quantity : 0 })));
      expect((await harnessPool.query(`SELECT statut,row_version FROM public.bon_livraison WHERE id=$1`, [deliveryId])).rows)
        .toEqual([{ statut: refuses ? "READY" : "SHIPPED", row_version: refuses ? preview.row_version : preview.row_version + 1 }]);
      expect((await harnessPool.query(`SELECT COUNT(*)::int AS count FROM public.stock_movements`)).rows).toEqual([{ count: refuses ? 0 : quantities.length }]);
      expect((await harnessPool.query(`SELECT COUNT(*)::int AS count FROM public.stock_movement_lines`)).rows).toEqual([{ count: refuses ? 0 : quantities.length }]);
      expect((await harnessPool.query(`SELECT COUNT(*)::int AS count FROM public.bon_livraison_command_receipts`)).rows).toEqual([{ count: refuses ? 0 : 1 }]);
    } finally {
      mocks.reverse().forEach((mock) => mock.mockRestore());
    }
  });

});

afterAll(async () => {
  await applicationPool?.end();
  await harnessPool?.end();
});
