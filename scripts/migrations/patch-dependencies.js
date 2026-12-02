// Deployed filenames and checksums stay immutable. Dependencies take precedence
// over their historical filename order in every migration entry point.
const DEPENDENCIES = Object.freeze({
  "20261201_execution_imported_inspection.sql": ["20261006_of_completion_before_planning.sql", "20260727_ged_core.sql"],
  "20261202_of_preplan_dossier_revisions.sql": [
    "20260723_stock_traceability_225.sql", "20260729_of_versioning_replanification_ar_370.sql",
    "20260904_customer_order_assembly_planning.sql", "20260906_planning_central.sql", "20260907_of_material_coverage.sql",
    "20260915_subcontract_operation_flow_968.sql", "20261006_of_completion_before_planning.sql",
    "20261007_purchase_preparations_902.sql", "20261105_fixed_of_dossier_1833.sql",
  ],
  "20261202_treatment_article_lot_tracking.sql": ["20260313_stock_articles_categories.sql"],
  "20261202_planning_workshop_capacity.sql": ["20260906_planning_central.sql", "20260709_hr_temps_deplacements.sql", "20260720_clients_360_hardening.sql"],
  "20261202_production_shortfall_assignments.sql": ["20260723_stock_traceability_225.sql", "20261009_production_receipt_lane_assignments_1029.sql", "20261127_consolidation_existing_surplus.sql"],
  "20261202_gamme_montage_operation_type.sql": ["20261011_gamme_assembly_operation_type_1146.sql"],
  "20261201_subcontract_supplier_receipts.sql": ["20261201_subcontract_plan_identity.sql", "20261201_subcontract_terminal_receipt.sql", "20260915_subcontract_operation_flow_968.sql"],
  "20261201_subcontract_plan_identity.sql": ["20260921_articles_purchase_flow.sql", "20260727_ged_core.sql", "20261027_intercompany_commercial_catalogue_1454.sql"],
  "20261130_delivery_promise_history_guard.sql": ["20261007_delivery_promises_821.sql"],
  "20261130_production_machining_groups.sql": ["20260915_subcontract_operation_flow_968.sql"],
  "20261127_stock_lot_numbering.sql": ["20261013_material_bar_identity_1256.sql"],
  "20261127_consolidation_existing_surplus.sql": ["20261102_consolidation_good_output_trigger_decimal_fix_1811.sql"],
  "20261126_special_process_purchase_pricing.sql": ["20261105_fixed_of_dossier_1833.sql", "20261010_recipe_numeric_precision_1062.sql"],
  "20261123_sub_piece_rank_scope.sql": ["20261123_sub_piece_reference.sql"],
  "20261123_sub_piece_reference.sql": ["20261123_crp_technical_pieces.sql"],
  "20261105_operation_profitability_1833.sql": ["20261105_purchase_capacity_1833.sql"],
  "20261105_purchase_capacity_1833.sql": ["20261105_material_operation_links_1833.sql"],
  "20261105_fixed_of_dossier_1833.sql": ["20261104_special_process_family_identity_1831.sql","20260905_production_preparation_consolidation_01.sql","20260729_methodes_gamme_referentials.sql"],
  "20261105_material_operation_links_1833.sql": ["20261105_fixed_of_dossier_1833.sql"],
  "20261104_special_process_family_identity_1831.sql": ["20260728_surface_finish_library_210.sql","20260730_surface_finish_family_comment_244.sql"],
  "20261102_open_orders_carco_1031.sql": ["20261102_carco_review_1032.sql","20261009_client_contract_catalog_1031.sql"],
  "20261102_supplier_portal_pilot_1806.sql": ["20260721_commandes_fournisseurs_core.sql"],
  "20261102_supplier_treatment_estimate_commands_1807.sql": ["20261102_supplier_portal_pilot_1806.sql"],
  "20261102_supplier_portal_recovery_request_1808.sql": ["20261102_supplier_portal_pilot_1806.sql"],
  "20261102_carco_review_1032.sql": ["20261101_demand_reference_mapping_1032.sql","20261031_demand_revision_receipts_1032.sql"],
  "20261102_consolidation_good_output_trigger_decimal_fix_1811.sql": ["20261102_consolidation_good_output_trigger_fix_1810.sql"],
  "20261102_consolidation_good_output_trigger_fix_1810.sql": ["20261102_consolidation_good_output_invariants_1809.sql"],
  "20261102_consolidation_good_output_invariants_1809.sql": [
    "20260905_production_preparation_consolidation_01.sql",
    "20261101_industrial_proposal_execution_1032.sql"
  ],
  "20261101_demand_reference_mapping_1032.sql": ["20261031_demand_pilot_1801.sql","20261031_industrial_planning_1032.sql"],
  "20261101_industrial_assumptions_1032.sql": ["20261031_industrial_planning_1032.sql"],
  "20261102_industrial_yield_qualification_1032.sql": ["20261031_industrial_planning_1032.sql"],
  // 2026-10-31/11-01 demand and portal pilot release.  Keep this explicit:
  // lexical filenames alone do not express cross-module foreign keys.
  "20261031_client_portal_delivery_receipts_1802.sql": [
    "20260814_client_portal_sol29.sql",
    "20260724_expedition_deliveries_226.sql"
  ],
  "20261031_demand_pilot_1801.sql": [
    "20260814_client_portal_sol29.sql",
    "20261009_client_contract_forecasts_1032.sql"
  ],
  "20261031_demand_revision_receipts_1032.sql": [
    "20261031_demand_pilot_1801.sql"
  ],
  "20261031_industrial_planning_1032.sql": [
    "20261009_client_contract_forecasts_1032.sql"
  ],
  "20261031_supplier_sandbox_1803.sql": [
    "20260721_commandes_fournisseurs_core.sql"
  ],
  "20261101_client_portal_commercial_cockpit_1804.sql": [
    "20260814_client_portal_sol29.sql",
    "20261009_client_contract_forecasts_1032.sql"
  ],
  "20261101_client_portal_operational_notices_1805.sql": [
    "20261031_client_portal_delivery_receipts_1802.sql"
  ],
  "20261101_delivery_service_evidence_1803.sql": [
    "20261031_client_portal_delivery_receipts_1802.sql",
    "20261007_delivery_promises_821.sql"
  ],
  "20261101_demand_firm_bindings_1032.sql": [
    "20261031_demand_pilot_1801.sql",
    "20261007_delivery_promises_821.sql"
  ],
  "20261101_demand_firm_drafts_1032.sql": [
    "20261101_demand_firm_bindings_1032.sql"
  ],
  "20261101_demand_materialization_operations_1032.sql": [
    "20261031_demand_pilot_1801.sql"
  ],
  "20261101_demand_auto_decisions_1032.sql": [
    "20261031_demand_pilot_1801.sql",
    "20261031_industrial_planning_1032.sql"
  ],
  "20261101_demand_counter_offers_1032.sql": [
    "20261031_demand_pilot_1801.sql"
  ],
  "20261101_demand_acknowledgement_queue_1032.sql": [
    "20261101_demand_firm_bindings_1032.sql",
    "20261101_demand_materialization_operations_1032.sql",
    "20261031_industrial_planning_1032.sql"
  ],
  "20261101_industrial_proposal_execution_1032.sql": [
    "20261031_industrial_planning_1032.sql"
  ],
  "20261016_account_mfa_requirement_1372.sql": [
    "20260815_privileged_mfa_sol32.sql"
  ],
  "20261016_directory_password_assurance_1372.sql": [
    "20261014_shared_directory_sites_1568.sql",
    "20261016_account_mfa_requirement_1372.sql"
  ],
  "20261014_autocontrol_capture_1328.sql": [
    "20260725_qualite_360_228.sql",
    "20260905_production_preparation_consolidation_01.sql"
  ],
  "20261013_proforma_affair_funding_1268.sql": [
    "20261014_finance_ged_profile_1268.sql"
  ],
  "20261014_finance_ged_profile_1268.sql": [
    "20260823_authoritative_pdf_ged_legacy_profile_cleanup.sql"
  ],
  // The SQL files are immutable and their lexical 20261027 names predate the
  // historical GED bridge. Keep the canonical runner and rehearsal aligned
  // with the actual schema contracts instead of renaming an applied seed.
  "20261027_metrology_ged_entity_type_1780.sql": [
    "20260227_metrologie_calibration.sql",
    "20260823_authoritative_pdf_ged_compatibility_bridge.sql",
    "20261027_metrology_ged_entity_type_1780_compat.sql",
    "20261027_metrology_scan_documents_1780.sql"
  ],
  "20261027_metrology_ged_entity_type_1780_compat.sql": [
    "20260227_metrologie_calibration.sql",
    "20261014_finance_ged_profile_1268.sql"
  ],
  "20261014_refund_reversals_1268.sql": [
    "20261014_advance_amount_credits_1268.sql"
  ],
  "20261014_advance_amount_credits_1268.sql": [
    "20261014_customer_refunds_1268.sql"
  ],
  "20261014_customer_refunds_1268.sql": [
    "20261014_advance_cash_vat_1268.sql"
  ],
  "20261014_advance_cash_vat_1268.sql": [
    "20261013_proforma_affair_funding_1268.sql",
    "20261014_finance_line_precision_1268.sql"
  ],
  "20261014_workshop_print_dispatch_1320.sql": [
    "20261014_of_workshop_folders_1320.sql",
    "20260907_of_dossier_completion.sql"
  ],
  "20261014_of_workshop_folders_1320.sql": [
    "20261014_of_document_print_intents_1320.sql"
  ],
  "20261014_of_document_print_intents_1320.sql": [
    "20260729_of_versioning_replanification_ar_370.sql"
  ],
  "20261013_minor_stock_compatibility_1294.sql": [
    "20261007_history_packaging_832.sql"
  ],
  "20261013_material_bar_identity_1256.sql": [
    "20261012_material_bar_identification_1248.sql",
    "20261012_physical_material_bar_movements_1246.sql"
  ],
  "20261012_material_bar_identification_1248.sql": [
    "20261012_physical_material_bar_quality_1246.sql",
    "20260814_identification_labels_sol30.sql"
  ],
  "20261012_physical_material_bar_quality_1246.sql": [
    "20261012_physical_material_bar_movements_1246.sql"
  ],
  "20261012_physical_material_bar_counts_1246.sql": [
    "20261012_physical_material_bar_movements_1246.sql",
    "20260901_stock_inventory_draft_adjustments.sql"
  ],
  "20261012_physical_material_bar_movements_1246.sql": [
    "20261012_physical_material_bars_1246.sql"
  ],
  "20261012_physical_material_bars_1246.sql": [
    "20260723_stock_traceability_225.sql",
    "20260908_material_debits.sql"
  ],
  "20261012_recovery_consolidation_additions_1034.sql": [
    "20261012_recovery_material_extensions_1034.sql",
    "20260907_of_dossier_completion.sql"
  ],
  "20261012_recovery_material_extensions_1034.sql": [
    "20261012_delivery_urgency_requests_1033.sql",
    "20261008_consolidation_material_holds_937.sql"
  ],
  "20261012_delivery_urgency_replenishments_1033.sql": [
    "20261012_delivery_urgency_requests_1033.sql",
    "20261009_production_receipt_lane_assignments_1029.sql"
  ],
  "20261012_delivery_urgency_restitutions_1033.sql": [
    "20261012_delivery_urgency_fees_1033.sql",
    "20261012_delivery_urgency_replenishments_1033.sql"
  ],
  "20261012_delivery_urgency_requests_1033.sql": [
    "20261009_stock_lane_routing_1028.sql",
    "20261010_reservation_shipments_promises_1109.sql",
    "20260905_production_preparation_consolidation_05_grants.sql",
    "20261008_stock_valuation_journal_977.sql"
  ],
  "20261012_delivery_urgency_fees_1033.sql": [
    "20261012_delivery_urgency_requests_1033.sql",
    "20260804_finance_settlement_state_469.sql"
  ],
  "20261011_finance_issuer_directory_1219.sql": [
    "20260827_einvoice_regulatory_data_599.sql"
  ],
  "20261010_partial_delivery_reservation_scope_1124.sql": [
    "20260724_expedition_deliveries_226.sql",
    "20260826_commandes_stock_reservations_livraisons_atomic.sql"
  ],
  "20261010_client_replenishment_fixed_lots_1032.sql": [
    "20261010_client_replenishment_roots_1032.sql"
  ],
  "20261010_client_replenishment_roots_1032.sql": [
    "20261010_client_replenishment_preparations_1032.sql",
    "20260905_production_preparation_consolidation_05_grants.sql"
  ],
  "20261010_client_replenishment_preparations_1032.sql": [
    "20261009_client_forecast_conversions_1032.sql"
  ],
  "20261009_client_forecast_conversions_1032.sql": [
    "20261009_client_contract_forecasts_1032.sql"
  ],
  "20261009_client_contract_forecasts_1032.sql": [
    "20261009_client_contract_calls_1031.sql"
  ],
  "20261009_client_contract_legacy_1031.sql": [
    "20261009_client_contract_calls_1031.sql",
    "20260218_commandes_clients_types_groupage.sql"
  ],
  "20261009_client_contract_calls_1031.sql": [
    "20261009_client_contract_catalog_1031.sql",
    "20260902_customer_order_reconciliation_698.sql"
  ],
  "20261009_client_contract_catalog_1031.sql": [
    "20261009_stock_lane_locations_1028.sql",
    "20261008_client_crm_925.sql",
    "20260804_article_unit_stock_contract.sql"
  ],
  "20261009_stock_lane_routing_1028.sql": [
    "20261009_stock_lane_locations_1028.sql",
    "20261009_production_receipt_lane_assignments_1029.sql"
  ],
  "20261009_stock_lane_locations_1028.sql": [
    "20260723_stock_traceability_225.sql",
    "20260826_z_lots_scope_canonicalization.sql",
    "20260904_customer_order_assembly_planning.sql"
  ],
  "20261009_production_receipt_lane_assignments_1029.sql": [
    "20261009_stock_lane_locations_1028.sql",
    "20261007_delivery_promises_821.sql",
    "20260904_customer_order_assembly_planning.sql"
  ],
  "20261008_stock_invoice_reconciliations_1022.sql": [
    "20261008_stock_value_adjustments_1007.sql",
    "20261008_stock_order_transport_1016.sql"
  ],
  "20261008_stock_value_adjustments_1007.sql": [
    "20261008_stock_opening_bases_1004.sql"
  ],
  "20261008_stock_order_transport_1016.sql": [
    "20261008_stock_acquisition_sources_980.sql"
  ],
  "20261008_stock_opening_bases_1004.sql": [
    "20261008_stock_manufacturing_allocations_1001.sql"
  ],
  "20261008_stock_manufacturing_allocations_1001.sql": [
    "20261008_stock_manufacturing_bases_998.sql"
  ],
  "20261008_stock_manufacturing_bases_998.sql": [
    "20261008_stock_manufacturing_sources_995.sql"
  ],
  "20261008_stock_manufacturing_sources_995.sql": [
    "20261008_stock_return_sources_986.sql",
    "20260723_production_receipts_223.sql",
    "20260726_production_execution_274.sql",
    "20260805_margin_engine_0001.sql",
    "20260811_margin_traceability_0002.sql"
  ],
  "20261008_stock_return_sources_986.sql": [
    "20261008_stock_cump_projection_983.sql",
    "20261007_material_source_yield_877.sql"
  ],
  "20261008_stock_cump_projection_983.sql": [
    "20261008_stock_acquisition_sources_980.sql"
  ],
  "20261008_stock_acquisition_sources_980.sql": [
    "20261008_stock_valuation_journal_977.sql",
    "20260721_commandes_fournisseurs_core.sql",
    "20260908_receipt_unit_snapshot.sql",
    "20260914_receipt_processing_1069.sql"
  ],
  "20261008_stock_valuation_journal_977.sql": [
    "20260223_stock_movements_apply_on_posted.sql",
    "20260723_stock_traceability_225.sql",
    "20260804_article_unit_stock_contract.sql"
  ],
  "20261008_quote_margin_source_snapshots_941.sql": [
    "20260325_devis_versioning_and_line_ownership.sql",
    "20260805_margin_engine_0001.sql",
    "20260811_margin_traceability_0002.sql"
  ],
  "20261008_consolidation_material_holds_937.sql": [
    "20261007_consolidation_material_transfers_815.sql",
    "20260909_consumable_need_reservations.sql"
  ],
  "20261008_planning_forecast_resources_931.sql": [
    "20260908_material_forecasts.sql"
  ],
  "20261008_client_crm_925.sql": [
    "20260720_clients_360_hardening.sql",
    "20260804_realtime_control_plane_v2.sql"
  ],
  "20261007_admin_account_recovery_901.sql": [
    "20260218_password_resets.sql",
    "20260811_account_provisioning_schema_repair.sql",
    "20260816_mfa_policy_and_device_labels.sql",
    "20260726_shopfloor_station_159.sql",
    "20260908_android_terminals_1038.sql"
  ],
  "20261007_purchase_preparations_902.sql": [
    "20260907_of_material_coverage.sql",
    "20260908_material_debits.sql",
    "20260909_consumable_of_revision.sql"
  ],
  "20261007_native_cutting_terminals_896.sql": [
    "20260909_supply_terminals.sql",
    "20261007_material_source_yield_877.sql"
  ],
  "20261007_maintenance_schedule_888.sql": [
    "20260722_machine_park_165.sql",
    "20260906_planning_central.sql",
    "20260908_material_debits.sql"
  ],
  "20261007_material_source_yield_877.sql": [
    "20260908_material_debits.sql",
    "20260908_material_remnants.sql",
    "20261007_production_flow_822.sql"
  ],
  "20260921_articles_purchase_flow.sql": [
    "20260914_receipt_processing_1069.sql",
    "20260909_consumable_procurement.sql"
  ],
  "20260914_receipt_processing_1069.sql": [
    "20260908_receipt_unit_snapshot.sql",
    "20260909_consumable_need_reservations.sql",
    "20260907_of_material_coverage.sql",
    "20260823_subcontract_work_packages_626.sql"
  ],
  "20260908_consultation_documents.sql": [
    "20260908_supplier_consultations.sql"
  ],
  "20260909_consumable_procurement.sql": [
    "20260909_consumables.sql"
  ],
  "20260909_grouped_supplier_receipts.sql": [
    "20260909_consumable_procurement.sql"
  ],
  "20260909_consumable_need_reservations.sql": [
    "20260909_grouped_supplier_receipts.sql"
  ],
  "20260909_consumable_of_revision.sql": [
    "20260909_consumable_need_reservations.sql"
  ],
  "20260909_supply_terminals.sql": [
    "20260908_android_terminals_1038.sql"
  ],
  "20261014_shared_directory_sites_1568.sql": [
    "20261014_initial_setup_1563.sql",
    "20261014_user_avatars_1563.sql"
  ],
  "20261014_user_avatars_1563.sql": [
    "20261014_initial_setup_1563.sql",
    "20260823_operational_media_access_611.sql"
  ],
  "20261014_initial_setup_1563.sql": [
    "20260811_account_provisioning_schema_repair.sql",
    "20261007_admin_account_recovery_901.sql",
    "20261007_maintenance_schedule_888.sql",
    "20260709_hr_temps_deplacements.sql",
    "20260727_user_multi_roles_315.sql",
    "20260729_finance_legal_mentions.sql",
    "20260827_einvoice_regulatory_data_599.sql",
    "20260729_methodes_gamme_referentials.sql"
  ]
});

function sortPatchNames(filenames) {
  return [...filenames].sort((left, right) => {
    const a = left.slice(0, -4);
    const b = right.slice(0, -4);
    if (b.startsWith(`${a}_`)) return -1;
    if (a.startsWith(`${b}_`)) return 1;
    return a.localeCompare(b, "en", { numeric: true, sensitivity: "base" });
  });
}

function orderPatchDependencies(filenames) {
  const present = new Set(filenames);
  const visited = new Set();
  const visiting = new Set();
  const ordered = [];
  function visit(filename) {
    if (visited.has(filename)) return;
    if (visiting.has(filename)) throw new Error(`Cyclic migration dependency: ${filename}`);
    visiting.add(filename);
    for (const prerequisite of DEPENDENCIES[filename] ?? []) {
      // A selected inventory can rely on prerequisites already in the database.
      if (present.has(prerequisite)) visit(prerequisite);
    }
    visiting.delete(filename);
    visited.add(filename);
    ordered.push(filename);
  }
  filenames.forEach(visit);
  return ordered;
}

module.exports = { DEPENDENCIES, orderPatchDependencies, sortPatchNames };
