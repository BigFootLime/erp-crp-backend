#!/usr/bin/env node

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Client } = require("pg");
const dotenv = require("dotenv");

const ROOT_DIR = path.resolve(__dirname, "..");
const DEFAULT_PATCH_DIR = path.join(ROOT_DIR, "db", "patches");
const MIGRATION_TABLE = "public.cerp_schema_migrations";
const LOCK_NAME = "cerp_schema_migrations";
const IMMUTABLE_ONLY_PATCHES = Object.freeze({
  "20261201_execution_imported_inspection.sql": "49f9a3404da5454cec9efea7110fa5d3057dfeea14efcd4cc49fff1a823a4814",
  "20261202_of_preplan_dossier_revisions.sql": "b8f79b5656b9238708ce643f795504a391215ed3cb58dea218b2b1822c9f6fa9",
  "20261202_treatment_article_lot_tracking.sql": "d2258872e8d9b2250413897c0f1171be4c4c27c72ff69be352e69c59b2c11615",
  "20261202_planning_workshop_capacity.sql": "da202379b840c0d1c2b2116e9e9636a1ad7f46a45806748789dcd77755eebc07",
  "20261202_production_shortfall_assignments.sql": "bad7821fda2f8d2ec0dfb2411039f79f13f4937e4f8e1c0500cf172d3b2fc31e",
  "20261202_gamme_montage_operation_type.sql": "42027a95c926a4115cba3f49f76a2e6919841618827c9ec10830cdfd3b1ee33e",
  "20261201_subcontract_supplier_receipts.sql": "e9f4e16860cf4cdaea3349c10ba54e5eb8dd360e1a1af1ee9cb2c3852d766a0f",
  "20261201_subcontract_plan_identity.sql": "de1a5b95b7040c5118b8ce31f23781ebad1be50292210f882a37e5208e64ef14",
  "20261130_cut_plan_reservation_sources.sql": "a82f9c9211246aaaf97373a5d5d3eae609d53817e04dcbcefff33b79cfb63f3c",
  "20261130_material_purchasing.sql": "5cc776b100b4e7640c329a6d9e57bceb30122bba8cb3e99e523f1236c97702b6",
  "20261130_delivery_promise_history_guard.sql": "57024c9002f586b31ff1d1b56769ff32d59888f8fe049f4f8f631d0d63438d8e",
  "20261130_production_machining_groups.sql": "afda3dc583522cf19569c83e2423178d0b4950696a6513700b12e3b978678769",
  "20261127_stock_lot_numbering.sql": "9e90d7f717a8defc93cd7c66bd95328f74c7daf796c0e78411d4c241f99de1f6",
  "20261127_consolidation_existing_surplus.sql": "f81d5bae4571297b2469d0ffcac9b54fa376755521bee20ebb8582cf718e84b4",
  "20261126_special_process_purchase_pricing.sql": "4c959b5e4b0c8600df293ff8eea4ee18f81d23e5235b98ce648e7cbd1e96fe8e",
  "20261126_receipt_operator_control.sql": "0773ff18fc32932409be9b4e4118a0392e7c0f44aead79650a113327df279f5c",
  "20261126_free_supplier_service_receipts.sql": "1d67647577cc34a49f1ffee0585f702fd5963dd8a161817697907537291e84aa",
  "20261113_stock_nuance_library.sql": "9317b8db4125b567035bc6463b2a90780edec0b13ac3dd5f18f4956cc3c1bc8d",
  '20261106_procurement_conforming_completion_1836.sql': 'eab590ad5aca08ed61fe3c1ee2de3cab5a690c5db0af61dfb855f89b64161032',
  '20261105_programming_progress_1834.sql': '09687df858c17fd1c1ff76d2718bf3df28f767cd89a796d81e55fa984768b904',
  '20261105_operation_profitability_1833.sql': 'fde4c45cf9af0f2ed155b7debea0f3b784ac3f7a7e03dd5d970b6f06e6ecf7c1',
  '20261105_purchase_capacity_1833.sql': '416f5aa588bf5d7abaf32007707afc5d99c9579c31f1f25a48dc9e90c56faef4',
  '20261105_fixed_of_dossier_1833.sql': 'da10acae9cb75275b9bd54635491ae3167902d60114afe6e201865b20a1991e0',
  '20261105_material_operation_links_1833.sql': 'd6214f6e079e4326b699a931a2444b02a9d371da64d7e6bb7bbd1f05a673ce80',
  '20261104_special_process_family_identity_1831.sql': '417a1bea8130ef0c8639f091b17be987906bdd2a87a08e20cc8ba6f38b7e56a0',
  "20261102_open_orders_carco_1031.sql": "4573ad3b70173f61e1ad1acfc231ac87533f4a1e4dfcabc68029bdff5a3e1329",
  "20261031_client_portal_delivery_receipts_1802.sql": "59cb1e123d4666eca575206032db4a076060594d9d1116adf3dc0db7d21824a8",
  "20261031_demand_pilot_1801.sql": "62ac4a173f739086fe31fd984384016777d306a455bac8e88b65cc4614c70f1b",
  "20261031_demand_revision_receipts_1032.sql": "2cc6474c968ad0c270550ecb2562236abf045458afdc9b363fdae696c2cadfc6",
  "20261101_client_portal_commercial_cockpit_1804.sql": "e7c3be70d8f7547a85702a482a64ab75357301e458ff8b8dfe5c3a6a499db111",
  "20261101_client_portal_operational_notices_1805.sql": "ab4c2677e9482d9215642dc905e851af2c226d55806e78ccad3c4f86776103b5",
  "20261101_delivery_service_evidence_1803.sql": "8d4f82162d37688e528d7ca81e20a7b249f506fcafc23c8d2b0bcbf7b9e1a5d6",
  "20261101_demand_acknowledgement_queue_1032.sql": "16fc803df16da61307aa100985dc7b604351b74f0a8dcb5814685e1be88f2059",
  "20261101_demand_auto_decisions_1032.sql": "12b9bf9d0793c6910a2957c875095036ef05e7e0e8d8c2bee051752ec1c409d3",
  "20261101_demand_counter_offers_1032.sql": "4a7ca0480aef119c3f7c8855d412fe12854ca6f3ae9baa2acfc8b309043e07c0",
  "20261101_demand_firm_bindings_1032.sql": "1ff5ed2b4dbed4c9d156fb83251fdfdc5d93d20ae5fd058801b1255f72b74e62",
  "20261101_demand_firm_drafts_1032.sql": "db77c008e0156ccded37980b8d20cae1cad697ad227595f15d5ede0115a3e929",
  "20261101_demand_materialization_operations_1032.sql": "841c71c4146a8f4e2f31c11d428c36bf47517a39c4d9c5f76d82ba03c7bfd8de",
  "20261101_demand_reference_mapping_1032.sql": "7472c5f00a0c08ca561c6bfbce7f43745a498a9d0b12df04ce3ee7e5304eb5e3",
  "20261102_supplier_portal_pilot_1806.sql": "b976ed77318a015238964d17f6be8df650ec84494e8910ee92b7abea1f3f8cb6",
  "20261102_supplier_treatment_estimate_commands_1807.sql": "026a3d4f47ec0ef8df76e39637f79ccc37bc8ae9a53c5a2d773e9e66d8761134",
  "20261102_carco_review_1032.sql": "f4fe1a52970953c79d2fb9c222aa0ca5c6926b736e0dd2a33a226ec8cdcc96d2",
  "20261031_industrial_planning_1032.sql": "39a021720a3d9bf14066f72d5b4022a162dd9f3de517d4482e9ef816ad21fb76",
  "20261101_industrial_assumptions_1032.sql": "ddbe2021ff048c9291e22124db8df791f16b96d0d1ff8150bcf06479d73a4fc6",
  "20261101_industrial_proposal_execution_1032.sql": "d3a2f7b6c025e9fd2e262befda8078ae77fec4f6fad5721209596ad7143a63c9",
  "20261102_consolidation_good_output_invariants_1809.sql": "252b6507b82ad32efdc9bd04c66744a2b912ac804d86f01f3d8a2b7ade3f6868",
  "20261102_consolidation_good_output_trigger_decimal_fix_1811.sql": "ec2fb673822486bde011a19d8d4b194d54f923596420c715bc73a0cb4873d2b2",
  "20261102_consolidation_good_output_trigger_fix_1810.sql": "59b215e30053a5634e8f3bdc6d194847129f78d5f25d72a13672cb7fe4f3dc09",
  "20261102_industrial_yield_qualification_1032.sql": "8b0a8737c3baa84cc029f763350020377bd6bd8e340e1e37693b80d91f227e3a",
  "20261102_supplier_portal_recovery_request_1808.sql": "ea849e872e5dae4a3010c0215ecf562d6753080fa8c3bd4dc74744453f801451",
  "20261027_zzzzzz_intercompany_refund_allocation_guard_1454.sql": "ddd523443ff759509e7d316ee049cd32361af858a59f43e1257cc96cfd89c7a5",
  "20261027_zzzzz_intercompany_standard_article_locks_1454.sql": "810c4d2029f5645a33eb5986ca0c699e1ca7fe3131c1c8c15e6cb06645d52860",
  "20261027_zzz_intercompany_dropship_commande_ligne_1454.sql": "ab1d64b4d564799d951c4697d801b01a81ab8de47ec532c2647d4de2cb58d3b8",
  "20261027_zzzz_intercompany_dropship_standard_invariants_1454.sql": "affb50a542f5983d76b561d8201af035f894473444503a1902d745cc9e4fb12e",
  "20261027_zz_intercompany_delivery_destination_1454.sql": "ad19e2fc63ed177f1135a90063a35cb12de10b06ae43b0905808473e6c34c595",
  "20261026_client_person_types_1454.sql": "22c501f2734b46acf3f5be3bad3efe305d2b240a14b38420f58ab122d52a94a8",
  "20261026_company_policy_projections_1454.sql": "f3d449774c7985471d243f7a815dbc182c76389f6587f4087f35d6f263e523b0",
  "20261027_00_intercompany_transport_1454.sql": "4c2bf40462097374641ca078fc1c824789a91651f22d2a7f6686bebc9f158a8b",
  "20261027_intercompany_commercial_catalogue_1454.sql": "3fa46f424c9a58e12a4ded839e74079c087e20ba80b6018298db1302f7495b2f",
  "20261027_intercompany_external_fulfilment_receipts_1454.sql": "9804bb818b48c1ec0c8f0a04c2ecc54c82877e352275e8563d0c5009d04936c5",
  "20261027_intercompany_invoice_sources_1454.sql": "b9bda5ab995fd01a9b4785ec1bc0e3aff40e859f94aaeb1016eb160abe345488",
  "20261027_intercompany_supplier_offer_revisions_1454.sql": "af127653cb6ee15c4270e00cc17cc453e9fa37241fcd2d666a129ff44db0caa8",
  "20261027_intercompany_transport_immutability_1454.sql": "bb48dcffcb237b3b3b99cd6d79de2620beb64e91672cc93f5a99b862b05b3d44",
  "20261027_z_intercompany_external_invoice_guard_1454.sql": "ba64015d06015167dcd1d3339d5d4595b2e90709d43bc52c98c134af814cfc3f",
  "20261027_metrology_scan_documents_1780.sql": "2b919939dc894949c3cc048343135b5f89a66bc9b43c66842ff2168025095e47",
  "20261027_metrology_legacy_import_1460.sql": "6a7996429ba92988314c694d044cb2424d3f1d790c6c8f5205c6f986945478b5",
  "20261026_metrology_md15_profile_codes.sql": "814333d4521a11239a4f70745ff6ff2e4cebb506617b4645cd4c9147cfe0ef1d",
  "20261025_outillage_catalogue_provenance.sql": "634a2197b1218936d51fbdd48b57d8940ba02706b0de0ab8d690bccb94560bf8",
  "20260921_articles_purchase_flow.sql": "82d747a678c59591404ec0d272fe96f50b400e08a14e7d1e70bac75298e0bfd0",
  "20260915_subcontract_operation_flow_968.sql": "d562dceacdf6b941baef77130520caa9c77f7272939afc3cc141b7ac89abf8f4",
  "20260915_duration_learning_965.sql": "60f1f43b40c38eb311d8d296726f8dae4bf81e85878021c970d41527253adcef",
  "20260914_receipt_processing_1069.sql": "72e3665019f649c8cbf9c9b919973bad7e046b37529c37313b88dd6f1f0721b2",
  "20260909_consumables.sql":
    "4568d0e60c950efa952fa998a3779640bf8419682a067bceb349e60cff98c8bf",
  "20260909_consumable_procurement.sql":
    "e0a11776c9245f7eb87729b54e6facc7e88eeebeb3f395815183bba6ac126fec",
  "20260909_grouped_supplier_receipts.sql":
    "efe536e8a6cd60c358ed296d0fc673a3d0f246335a61a950b61f64330a7d6ffc",
  "20260909_consumable_need_reservations.sql":
    "952f3d69ed129df856864a68c0c89bec2f74e8703ca4543a4ef0c1a0fd8b095a",
  "20260908_android_terminals_1038.sql":
    "5372c1d596f41a34e379beea58fc1da8ef020ee13dc31330a76a44b168c754a4",
  "20260908_android_automatic_time_1038.sql":
    "5d001ab0c47347302635dc882ed04f65308746723ca5994dfe940a5051907ff4",
  "20260909_supply_terminals.sql":
    "51416563b6a98006569c930d86a6d53f2526793b0d4b207790680bab6241341d",
  "20260909_consumable_of_revision.sql":
    "ca2bdffeac30ae585a9cc69fa51bd56f39a463f8076b04b9919f2a6410ad254c",
  "20260906_planning_central.sql":
    "efeb375ee3ba8116d54c13dc5fec8ea21fd991e29536f7fdb0756119740506d8",
  "20260906_planning_central_batch_constraints.sql":
    "4624da2fcfe8c41ed31a667b53c20009d999b3bcd4118ea05589a8b98b66435d",
  "20260906_planning_resource_invalidation.sql":
    "4e5bc5f12c1269507bf2b31d12b2751a9504e73332be1cad9b18d0ee9997502a",
  "20260216_planning_visuals_programmation.sql":
    "e220d040caae9b18bb42d3c970104b2d2612bce53dac6b43c4aac60268491a1b",
  "20260804_auth_rate_limit_buckets.sql":
    "f61120b4068a36138b1d85c0269f764061a525aab6141f99df9c93ad6c5d27a2",
  "20260804_finance_settlement_state_469.sql":
    "55e8cb8304d71e790056111e6452b8825fc5349b88976bd0eea281359da543d5",
  "20260805_adv_reminders.sql":
    "df06021c03898c4e719634ab753c986122ad4645ffb7c146c6be0e4954c40616",
  "20260805_planning_convergence_governance.sql":
    "4ac0aa05dc489ae5f882491e7b41cc6e96ac3bcaabd554ecddfb82d6580734dc",
  "20260805_programmation_safe_reschedule_0004.sql":
    "341f7911a7bcb479fce6602d0567c51d47f083a08b37409e55d05cf3110f01b5",
  "20260805_quality_delivery_release_gate_0005.sql":
    "ceff91b88820e9943d199f71a73e32fd4f994d383f76aabb620ea648c9d1ae53",
  "20260805_station_offline_queue_0006.sql":
    "3e223c43698bdf3399ab2d37e6493d0d014952eb0fe877cdeb1c4b4f7f7db3da",
  "20260810_stock_old_new_navigation_446.sql":
    "4900f01411ab89349874fcd6d28993aa34a1ec560320d4d32b05489800bf3b9b",
  "20260803_admin_user_provisioning_boundary.sql":
    "c1b706a1d9ba046e63e7e0b05dfc132272bb27fccda7bd0efe8cf481ffbd5ca5",
  "20260804_article_unit_stock_contract.sql":
    "cd7b4bba961e2b9783cb3046e3f3dba794b8ce68c8252377f3ecbe105007d607",
  "20260809_account_invitation_activation.sql":
    "07fb4d08c4cd0bcf07abd1eb295a30db61b5d64f66d00406f4a24a4291fa4911",
  "20260810_stock_movement_event_correlation.sql":
    "736887f658a39504d7cd499cd6b630e05eba0e7fcaa8ecda9f3d92083a1278be",
  "20260810_system_reference_data_readiness.sql":
    "8a6bfa740ddc6e80f7b19ace948a92df379cc0df097879e9f5d125758a9f8eec",
  "20260811_account_provisioning_schema_repair.sql":
    "e4a994888e3ff0dc38923a128216647f76919d4001efc70e26219742befca116",
  "20260811_base_unit_drift_repair.sql":
    "53e6d11928dcd329b80fd493932aa29d2f0f65874b20a2cd1daa4e9a8847eb66",
  "20260811_ged_antivirus_quarantine.sql":
    "7e1e026c8a16be2609f072434d1930afbd248a543d96e3b013e89426fdaa1336",
  "20260811_production_readiness_center.sql":
    "2657f0f1eeca1a708a32ec41ae4c2a9eb2755df074d0a7984ccebcfce6b2dde5",
  "20260814_planning_execution_intelligence_0021.sql":
    "ca667814cae65e695ec45dccf407752432aa9e6f7e61b4d9a38ae6fcfd339107",
  "20260814_sol22_quality_intelligence.sql":
    "adf2b97867ef23f9c40ecd5df7c271cd40cc4d4d67c04cc60e7444f2cf367264",
  "20260814_adv_reliability_sol23.sql":
    "f14a8d356312133841168e681f4266142ff95f7e4a07dc6c2a18dd50b9a4f52e",
  "20260814_project_operations_sol24.sql":
    "e978abeb2b6758744d3824540b2552ef6b6ca90f0c634bc49dd7af403d4e8cd9",
  "20260814_admin_operations_sol25.sql":
    "741a16b710835f4bc05dcac52c7ba5ceb74504c962bfe4307805d2071142d3f3",
  "20260814_electronic_invoicing_sol26.sql":
    "03da2f92e7c99e1ffe437fb5443517585a9c20765322d85ab0cb83e378f7968e",
  "20260814_accounting_export_sol27.sql":
    "7daeedd829315f64e5bd5752a15047a45c80b0836093d135815305623b61e309",
  "20260814_api_contract_webhooks_sol28.sql":
    "42d9f33de100499836e7c1d58ef49e91daffa4af3861c59536bc2d0ab0f87f1f",
  "20260814_client_portal_sol29.sql":
    "d5c203c1c44f61b2b296d8fd08a5a35eb8b65060200119cbf7fe873f215d0f5c",
  "20260814_identification_labels_sol30.sql":
    "e9a2a116945105fbcce2a4ecc7246b3c9708a9d64920ed5f7a8ef94dc3740a7d",
  "20260815_privileged_mfa_sol32.sql":
    "1050fe92489eed4e25a75b7810b37545c702bfbb8baa860c46396b9a748545f4",
  "20260815_reference_data_center_sol33.sql":
    "a40f4948dfbcee7de8eb00d9077f499a2b92bdda863b6728f29d8e62751a899f",
  "20260815_historical_test_guard_convergence_sol43.sql":
    "f3ccb16d3f85e03f1b00f710a9d28eda70dc6818b26353d081ac17fa41dce119",
  "20260815_z_client_contact_idempotency_grants_sol43.sql":
    "98490c2b57a98cf129ee4ce71bc878d4d5034a39ce46f95dc0e9b192ce67b302",
  "20260819_devis_preparation_idempotency_grants_002_003.sql":
    "6958f41fc10b65af6447eac2205eb0b57a7d345f6f62e7f09da64ac17f70d6f2",
  "20260819_client_portal_auth_attempt_update_grant_004.sql":
    "133e0b49689d94f2b507a9bb32de19ace74b492c75ed999a3a8128fbaf1630fe",
  "20260819_mfa_expired_artifact_cleanup_delete_grant.sql":
    "4e7dc39721970b14cd515d12658f79bf9e95d46d684d1e06204f78f60c2dbb0b",
  "20260827_z_accounting_export_supplier_677.sql":
    "0344c68426dbf7437e1db7e077df68499e11f7d989cd53e1cb131042755f4f16",
  "20260827_einvoice_regulatory_data_599.sql":
    "76f06374a17e0679e16befde6926068d1d012cf8e83dbb0deba77e2aedb56f0f",
  "20260827_supplier_invoices_675.sql":
    "4e3f6747bab9a649d6dd93a0c62c6314c098254249319f65375aeedd2a58c8d1",
  "20260827_z_einvoice_credit_reporting_676.sql":
    "1021100ef8b8d912dfaf690b1057d357582b73675e907fd5464d860d61ded5fe",
  "20260831_stock_article_inventory_revision_ux.sql":
    "6eed117fb4cd8f76fe178eea4bf9ba0c3083683dcf73075da3dab105d9f139d0",
  "20260901_stock_inventory_draft_adjustments.sql":
    "d1e06779acbf657dd68521762d45432a81f8aefdec870541bb38e4c9fab81117",
  "20260902_customer_order_reconciliation_698.sql":
    "df4b000e8db91dc7bf37fb0bb54b37a48cc1cc404427276faef409bd5c60d6c1",
  "20260903_customer_order_technical_maturation.sql":
    "7a1e9221563f6b92c4e3e4f9c8c75a2f586ba9f15a9a0739c57e02bbe6fefb9e",
  "20260905_production_preparation_consolidation_01.sql":
    "7ba3fad285c5ed5f6123d826a7763d1a64b2ca95eb7c0104aaad165bf603a6d7",
  "20260905_production_preparation_consolidation_02.sql":
    "f13bb056b0ffcc0ada6f1d40da1ba13bd48e89ba76bcc4fd681286ddd985bcb9",
  "20260905_production_preparation_consolidation_03.sql":
    "051f4ca60fd5ee45075cb402a7e0ea9f892e1d1d2986b2833b38e039d402b718",
  "20260905_production_preparation_consolidation_04.sql":
    "78e0700d50c65ba05565b9cb042fa6cc75ef6d00839f5ae4bf8e961752d4ef6b",
  "20260905_production_preparation_consolidation_05_grants.sql":
    "05f1a5c11c9e2f319f593501d9a4187b429a2b9a035ef581523f9ab63cf65bd1",
});
const REALTIME_V1_FILENAME = "20260804_realtime_shared_control_plane.sql";
const REALTIME_V1_SHA256 = "a532c87aa9962b6171b65db421ee82069ed177bf6f5becb52295df4dacbc76f6";
const REALTIME_V2_FILENAME = "20260804_realtime_control_plane_v2.sql";

dotenv.config({ path: path.join(ROOT_DIR, ".env") });

function parseArgs(argv) {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith("--") ? args.shift() : "status";
  let patchDirWasSpecified = false;
  let inventoryDirWasSpecified = false;
  const options = {
    command,
    dryRun: false,
    check: false,
    patchDir: DEFAULT_PATCH_DIR,
    inventoryDir: null,
    only: null,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--check") {
      options.check = true;
    } else if (arg === "--patch-dir") {
      patchDirWasSpecified = true;
      options.patchDir = path.resolve(args[++i]);
    } else if (arg.startsWith("--patch-dir=")) {
      patchDirWasSpecified = true;
      options.patchDir = path.resolve(arg.slice("--patch-dir=".length));
    } else if (arg === "--inventory-dir") {
      inventoryDirWasSpecified = true;
      options.inventoryDir = path.resolve(args[++i]);
    } else if (arg.startsWith("--inventory-dir=")) {
      inventoryDirWasSpecified = true;
      options.inventoryDir = path.resolve(arg.slice("--inventory-dir=".length));
    } else if (arg === "--only") {
      if (options.only !== null) throw new Error("--only may be specified only once");
      options.only = args[++i];
    } else if (arg.startsWith("--only=")) {
      if (options.only !== null) throw new Error("--only may be specified only once");
      options.only = arg.slice("--only=".length);
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.inventoryDir === null) options.inventoryDir = options.patchDir;

  if (options.only !== null) {
    if (!options.only || options.only.includes("/") || options.only.includes("\\")) {
      throw new Error("--only requires one exact patch basename");
    }
    if (!Object.prototype.hasOwnProperty.call(IMMUTABLE_ONLY_PATCHES, options.only)) {
      throw new Error(`--only is not registered as an immutable patch selection: ${options.only}`);
    }
    if (command === "baseline") {
      throw new Error("--only is not supported for metadata-only baseline operations");
    }
    if (patchDirWasSpecified) {
      throw new Error(
        "--only always validates the canonical db/patches inventory and cannot be combined with --patch-dir"
      );
    }
    if (inventoryDirWasSpecified) {
      throw new Error("--only always uses the canonical db/patches inventory and cannot be combined with --inventory-dir");
    }
  }

  return options;
}

function printHelp() {
  console.log(`Usage:
  node scripts/db-patches.js status [--check] [--only FILE] [--patch-dir DIR] [--inventory-dir DIR]
  node scripts/db-patches.js up [--dry-run] [--only FILE] [--patch-dir DIR] [--inventory-dir DIR]
  node scripts/db-patches.js baseline [--dry-run] [--patch-dir DIR] [--inventory-dir DIR]

Commands:
  status    Show applied, pending, and checksum mismatch status.
  up        Apply pending SQL patches from db/patches in filename order.
  baseline  Record current patch files as already applied without executing SQL.

Notes:
  - Requires DATABASE_URL.
  - Stores patch metadata in ${MIGRATION_TABLE}.
  - --only accepts a registered immutable basename and validates the complete inventory first.
  - --patch-dir selects patches to apply; --inventory-dir supplies the complete catalogue for applicability guards.
  - Does not print connection strings or secrets.
`);
}

function canonicalizeSqlForHash(sql) {
  return sql.replace(/\r\n?/g, "\n");
}

function sha256Sql(sql) {
  return crypto
    .createHash("sha256")
    .update(canonicalizeSqlForHash(sql), "utf8")
    .digest("hex");
}

function sanitizeLeadingBom(sql) {
  let sanitized = sql;
  let previous;
  do {
    previous = sanitized;
    sanitized = sanitized.replace(/^([^\S\uFEFF]*)\uFEFF/, "$1 ");
  } while (sanitized !== previous);
  return sanitized;
}

function isIdentifierContinuation(char) {
  return Boolean(char) && (/[A-Za-z0-9_$]/.test(char) || char.codePointAt(0) >= 0x80);
}

function hasEscapeStringPrefix(sql, quoteIndex) {
  if (quoteIndex < 1 || !/[eE]/.test(sql[quoteIndex - 1])) return false;
  return quoteIndex === 1 || !isIdentifierContinuation(sql[quoteIndex - 2]);
}

function listPatches(patchDir) {
  if (!fs.existsSync(patchDir)) {
    throw new Error(`Patch directory not found: ${patchDir}`);
  }

  const filenames = fs.readdirSync(patchDir)
    .filter((name) => name.endsWith(".sql"));
  const { orderPatchDependencies, sortPatchNames } = require("./migrations/patch-dependencies");
  return orderPatchDependencies(sortPatchNames(filenames)).map((filename) => {
      const fullPath = path.join(patchDir, filename);
      const sql = fs.readFileSync(fullPath, "utf8");
      const sha256 = sha256Sql(sql);
      return { filename, fullPath, sql, sha256 };
    });
}

function validateSelectionAgainstInventory(patches, inventory) {
  const inventoryByFilename = new Map(inventory.map((patch) => [patch.filename, patch]));
  for (const patch of patches) {
    const cataloguePatch = inventoryByFilename.get(patch.filename);
    if (!cataloguePatch) {
      throw new Error(`Selected patch ${patch.filename} is missing from the applicability inventory.`);
    }
    if (cataloguePatch.sha256 !== patch.sha256) {
      throw new Error(`Selected patch ${patch.filename} does not match the applicability inventory checksum.`);
    }
  }
}

function canonicalPathKey(value) {
  const normalized = path.normalize(path.resolve(value));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function validateImmutableInventoryPath(patchDir, onlyFilename) {
  if (onlyFilename === null || onlyFilename === undefined) return;

  if (canonicalPathKey(patchDir) !== canonicalPathKey(DEFAULT_PATCH_DIR)) {
    throw new Error("Immutable --only requires the canonical db/patches inventory");
  }

  const directoryMetadata = fs.lstatSync(DEFAULT_PATCH_DIR);
  const realDirectory = fs.realpathSync.native(DEFAULT_PATCH_DIR);
  if (
    !directoryMetadata.isDirectory()
    || directoryMetadata.isSymbolicLink()
    || canonicalPathKey(realDirectory) !== canonicalPathKey(DEFAULT_PATCH_DIR)
  ) {
    throw new Error("Immutable --only refuses a substituted or symbolic-link patch directory");
  }

  for (const entry of fs.readdirSync(DEFAULT_PATCH_DIR, { withFileTypes: true })) {
    if (!entry.name.endsWith(".sql")) continue;
    const expectedPath = path.join(DEFAULT_PATCH_DIR, entry.name);
    const fileMetadata = fs.lstatSync(expectedPath);
    const realFile = fs.realpathSync.native(expectedPath);
    if (
      !entry.isFile()
      || entry.isSymbolicLink()
      || !fileMetadata.isFile()
      || fileMetadata.isSymbolicLink()
      || canonicalPathKey(realFile) !== canonicalPathKey(expectedPath)
    ) {
      throw new Error(`Immutable --only refuses a substituted or symbolic-link patch file: ${entry.name}`);
    }
  }
}

function immutableOnlyPatch(patches, onlyFilename) {
  if (onlyFilename === null || onlyFilename === undefined) return null;

  const matches = patches.filter((patch) => patch.filename === onlyFilename);
  if (matches.length !== 1) {
    throw new Error(
      `Immutable --only patch must exist exactly once in the global inventory: ${onlyFilename}`
    );
  }

  const patch = matches[0];
  const expectedSha256 = IMMUTABLE_ONLY_PATCHES[onlyFilename];
  if (patch.sha256 !== expectedSha256) {
    throw new Error(
      `Immutable --only checksum mismatch for ${onlyFilename}: expected canonical LF SHA-256 ${expectedSha256}, found ${patch.sha256}`
    );
  }
  return patch;
}

function topLevelSqlStatements(sql) {
  const statements = [];
  let statementStart = -1;
  let statementText = "";

  function appendPlaceholder(value) {
    if (statementStart === -1) {
      statementStart = value.start;
    }
    statementText += value.text;
  }

  for (let index = 0; index < sql.length;) {
    const char = sql[index];
    const next = sql[index + 1];

    if (char === "-" && next === "-") {
      if (statementStart !== -1) statementText += " ";
      index += 2;
      while (index < sql.length && sql[index] !== "\n" && sql[index] !== "\r") index += 1;
      continue;
    }

    if (char === "/" && next === "*") {
      if (statementStart !== -1) statementText += " ";
      let depth = 1;
      index += 2;
      while (index < sql.length && depth > 0) {
        if (sql[index] === "/" && sql[index + 1] === "*") {
          depth += 1;
          index += 2;
        } else if (sql[index] === "*" && sql[index + 1] === "/") {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      continue;
    }

    if (char === "'" || char === '"') {
      const quote = char;
      const backslashEscapes = quote === "'" && hasEscapeStringPrefix(sql, index);
      appendPlaceholder({ start: index, text: quote === "'" ? " 'literal' " : ' "identifier" ' });
      index += 1;
      while (index < sql.length) {
        if (backslashEscapes && sql[index] === "\\") {
          index += Math.min(2, sql.length - index);
        } else if (sql[index] === quote && sql[index + 1] === quote) {
          index += 2;
        } else if (sql[index] === quote) {
          index += 1;
          break;
        } else {
          index += 1;
        }
      }
      continue;
    }

    if (char === "$") {
      const tagMatch = sql.slice(index).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch && !isIdentifierContinuation(sql[index - 1])) {
        const tag = tagMatch[0];
        appendPlaceholder({ start: index, text: " $quoted$ " });
        const closingIndex = sql.indexOf(tag, index + tag.length);
        index = closingIndex === -1 ? sql.length : closingIndex + tag.length;
        continue;
      }
    }

    if (char === ";") {
      if (statementStart !== -1 && statementText.trim() !== "") {
        statements.push({ start: statementStart, end: index + 1, text: statementText.trim() });
      }
      statementStart = -1;
      statementText = "";
      index += 1;
      continue;
    }

    if (statementStart === -1 && (/\s/.test(char) || char === "\uFEFF")) {
      index += 1;
      continue;
    }

    if (statementStart === -1) statementStart = index;
    statementText += char;
    index += 1;
  }

  if (statementStart !== -1 && statementText.trim() !== "") {
    statements.push({ start: statementStart, end: sql.length, text: statementText.trim() });
  }

  return statements;
}

function transactionControlKind(statementText) {
  const normalized = statementText.replace(/\s+/g, " ").trim().toUpperCase();
  if (/^(?:BEGIN(?: (?:WORK|TRANSACTION))?|START TRANSACTION)$/.test(normalized)) {
    return "begin";
  }
  if (/^COMMIT(?: (?:WORK|TRANSACTION))?$/.test(normalized)) {
    return "commit";
  }
  if (
    /^(?:BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE(?:\s+SAVEPOINT)?|PREPARE\s+TRANSACTION|COMMIT\s+PREPARED|ROLLBACK\s+PREPARED|SET\s+(?:LOCAL\s+)?TRANSACTION|SET\s+SESSION\s+CHARACTERISTICS\s+AS\s+TRANSACTION)(?:\s|$)/.test(
      normalized
    )
  ) {
    return "unsupported";
  }
  return null;
}

function blankStatement(sql, statement) {
  return sql.slice(0, statement.start)
    + sql.slice(statement.start, statement.end).replace(/[^\r\n]/g, " ")
    + sql.slice(statement.end);
}

function sqlWithoutOuterTransaction(sql, filename = "SQL patch") {
  const statements = topLevelSqlStatements(sql);
  const controls = statements
    .map((statement) => ({ ...statement, kind: transactionControlKind(statement.text) }))
    .filter((statement) => statement.kind !== null);

  if (
    controls.length === 2
    && controls[0].kind === "begin"
    && controls[1].kind === "commit"
    && controls[0].start === statements[0]?.start
    && controls[1].start === statements[statements.length - 1]?.start
  ) {
    let executableSql = blankStatement(sql, controls[1]);
    executableSql = blankStatement(executableSql, controls[0]);
    return sanitizeLeadingBom(executableSql);
  }

  if (controls.length > 0) {
    throw new Error(
      `${filename} contains unsupported transaction control; use one outer BEGIN/COMMIT pair or none.`
    );
  }

  return sanitizeLeadingBom(sql);
}

async function tableExists(client) {
  const result = await client.query(`
    SELECT to_regclass($1) IS NOT NULL AS exists
  `, [MIGRATION_TABLE]);
  return result.rows[0]?.exists === true;
}

async function ensureMigrationTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${MIGRATION_TABLE} (
      filename text PRIMARY KEY,
      sha256 text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function getApplied(client) {
  if (!(await tableExists(client))) {
    return new Map();
  }

  const result = await client.query(`
    SELECT filename, sha256, applied_at
    FROM ${MIGRATION_TABLE}
    ORDER BY filename
  `);

  return new Map(result.rows.map((row) => [row.filename, row]));
}

function buildStatuses(patches, applied, applicability = new Map()) {
  return patches.map((patch) => {
    const row = applied.get(patch.filename);
    const decision = applicability.get(patch.filename);
    if (!row) {
      if (decision) return { ...patch, ...decision };
      return { ...patch, status: "pending" };
    }
    if (row.sha256 !== patch.sha256) {
      return {
        ...patch,
        status: "checksum-mismatch",
        appliedAt: row.applied_at,
        appliedSha256: row.sha256,
      };
    }
    return { ...patch, status: "applied", appliedAt: row.applied_at };
  });
}

async function assertImmutableRealtimeV1Provenance(client, patches, applied) {
  if (!patches.some((patch) => patch.filename === REALTIME_V2_FILENAME)) return;
  const v1 = applied.get(REALTIME_V1_FILENAME);
  if (v1 && v1.sha256 !== REALTIME_V1_SHA256) {
    throw new Error(
      `Refusing ${REALTIME_V2_FILENAME}: ${REALTIME_V1_FILENAME} has unexpected ledger checksum ${v1.sha256}.`
    );
  }
  if (!applied.has(REALTIME_V2_FILENAME)) return;
  const relation = await client.query(
    "SELECT to_regclass('public.realtime_control_plane_v2_provenance') IS NOT NULL AS relation_exists"
  );
  if (relation.rows[0]?.relation_exists !== true) {
    throw new Error(`Refusing ${REALTIME_V2_FILENAME}: immutable v1 provenance relation is missing.`);
  }
  const result = await client.query(`
    SELECT inherited_v1, source_v1_sha256
    FROM public.realtime_control_plane_v2_provenance
    WHERE singleton
  `);
  const provenance = result.rows[0];
  const valid = provenance
    && (
      (provenance.inherited_v1 === true
        && provenance.source_v1_sha256 === REALTIME_V1_SHA256
        && v1?.sha256 === REALTIME_V1_SHA256)
      || (provenance.inherited_v1 === false
        && provenance.source_v1_sha256 === null
        && !v1)
    );
  if (!valid) {
    throw new Error(`Refusing ${REALTIME_V2_FILENAME}: immutable v1 provenance does not match the migration ledger.`);
  }
}

function printStatuses(statuses) {
  const counts = statuses.reduce((acc, item) => {
    acc[item.status] = (acc[item.status] || 0) + 1;
    return acc;
  }, {});

  for (const item of statuses) {
    console.log(`${item.status.padEnd(18)} ${item.filename}`);
  }

  console.log("");
  console.log(`Summary: applied=${counts.applied || 0} pending=${counts.pending || 0} not-applicable-finance-profile=${counts["not-applicable-finance-profile"] || 0} checksum-mismatch=${counts["checksum-mismatch"] || 0}`);
}

async function resolvedStatuses(client, patches, applied, inventory = patches) {
  const { resolveClosedSeedApplicability } = require("./migrations/metrology-ged-applicability");
  return buildStatuses(patches, applied, await resolveClosedSeedApplicability(client, inventory, applied));
}

async function withClient(fn) {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required");
  }

  const client = new Client({ connectionString });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function withMigrationLock(client, fn) {
  await client.query("SELECT pg_advisory_lock(hashtext($1))", [LOCK_NAME]);
  try {
    return await fn();
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext($1))", [LOCK_NAME]);
  }
}

async function runStatus(client, patches, { check, only, inventoryPatches = patches }) {
  immutableOnlyPatch(patches, only);
  const applied = await getApplied(client);
  await assertImmutableRealtimeV1Provenance(client, patches, applied);
  const statuses = await resolvedStatuses(client, patches, applied, inventoryPatches);
  printStatuses(statuses);

  const mismatches = statuses.filter((item) => item.status === "checksum-mismatch");
  const selected = only
    ? statuses.find((item) => item.filename === only)
    : null;
  const pending = selected
    ? (selected.status === "pending" ? [selected] : [])
    : statuses.filter((item) => item.status === "pending");
  if (selected) {
    console.log("");
    console.log(`Immutable selection: ${selected.filename} is ${selected.status}.`);
  }
  if (mismatches.length > 0 || (check && pending.length > 0)) {
    process.exitCode = 1;
  }
}

async function recordMigration(client, patch) {
  await client.query(`
    INSERT INTO ${MIGRATION_TABLE} (filename, sha256, applied_at)
    VALUES ($1, $2, statement_timestamp())
  `, [patch.filename, patch.sha256]);
}

async function applyPatch(client, patch) {
  const executableSql = sqlWithoutOuterTransaction(patch.sql, patch.filename);

  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [LOCK_NAME]);
    // Keep the server lexer aligned with sqlWithoutOuterTransaction even when
    // a database or role default was configured with the legacy `off` value.
    await client.query("SET LOCAL standard_conforming_strings = on");
    await client.query(executableSql);
    await recordMigration(client, patch);
    await client.query("COMMIT");
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (_) {
      // Preserve the original patch or registry error.
    }
    throw error;
  }
}

async function runUp(client, patches, { dryRun, only, inventoryPatches = patches }) {
  immutableOnlyPatch(patches, only);
  if (dryRun) {
    const applied = await getApplied(client);
    await assertImmutableRealtimeV1Provenance(client, patches, applied);
    const statuses = await resolvedStatuses(client, patches, applied, inventoryPatches);
    const mismatches = statuses.filter((item) => item.status === "checksum-mismatch");
    const selected = only ? statuses.find((item) => item.filename === only) : null;
    const pending = selected
      ? (selected.status === "pending" ? [selected] : [])
      : statuses.filter((item) => item.status === "pending");
    printStatuses(statuses);
    if (mismatches.length > 0) {
      throw new Error(
        "Refusing dry-run selection because one or more applied files changed checksum."
      );
    }
    console.log("");
    if (selected) console.log(`Immutable selection: ${selected.filename} is ${selected.status}.`);
    console.log(`Dry-run: ${pending.length} patch(es) would be applied.`);
    return;
  }

  await withMigrationLock(client, async () => {
    await ensureMigrationTable(client);
    const applied = await getApplied(client);
    await assertImmutableRealtimeV1Provenance(client, patches, applied);
    const statuses = await resolvedStatuses(client, patches, applied, inventoryPatches);
    const mismatches = statuses.filter((item) => item.status === "checksum-mismatch");
    if (mismatches.length > 0) {
      printStatuses(statuses);
      throw new Error("Refusing to apply patches because one or more applied files changed checksum.");
    }

    const selected = only ? statuses.find((item) => item.filename === only) : null;
    const pending = selected
      ? (selected.status === "pending" ? [selected] : [])
      : statuses.filter((item) => item.status === "pending");
    if (selected) console.log(`Immutable selection: ${selected.filename} is ${selected.status}.`);
    for (const patch of pending) {
      // A compatibility migration can make a later immutable seed explicitly
      // non-applicable. Re-read the ledger/profile between patches so no
      // decision is based on the pre-loop snapshot.
      const currentStatuses = await resolvedStatuses(client, patches, await getApplied(client), inventoryPatches);
      const current = currentStatuses.find((item) => item.filename === patch.filename);
      if (current?.status !== "pending") {
        console.log(`${current?.status} ${patch.filename}`);
        continue;
      }
      console.log(`Applying ${patch.filename}`);
      await applyPatch(client, patch);
    }
    console.log(`Applied ${pending.length} patch(es).`);
  });
}

async function runBaseline(client, patches, { dryRun, inventoryPatches = patches }) {
  if (dryRun) {
    const applied = await getApplied(client);
    await assertImmutableRealtimeV1Provenance(client, patches, applied);
    const statuses = await resolvedStatuses(client, patches, applied, inventoryPatches);
    printStatuses(statuses);
    console.log("");
    console.log("Dry-run: patch metadata would be recorded without executing SQL.");
    return;
  }

  await withMigrationLock(client, async () => {
    await ensureMigrationTable(client);
    const applied = await getApplied(client);
    await assertImmutableRealtimeV1Provenance(client, patches, applied);
    const statuses = await resolvedStatuses(client, patches, applied, inventoryPatches);
    const mismatches = statuses.filter((item) => item.status === "checksum-mismatch");
    if (mismatches.length > 0) {
      printStatuses(statuses);
      throw new Error("Refusing to baseline because one or more applied files changed checksum.");
    }

    const pending = statuses.filter((item) => item.status === "pending");
    for (const patch of pending) {
      await recordMigration(client, patch);
    }
    console.log(`Baselined ${pending.length} patch(es) without executing SQL.`);
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  validateImmutableInventoryPath(options.patchDir, options.only);
  const patches = listPatches(options.patchDir);
  const inventoryPatches = options.inventoryDir === options.patchDir ? patches : listPatches(options.inventoryDir);
  validateSelectionAgainstInventory(patches, inventoryPatches);
  immutableOnlyPatch(patches, options.only);

  await withClient(async (client) => {
    if (options.command === "status") {
      await runStatus(client, patches, { ...options, inventoryPatches });
    } else if (options.command === "up") {
      await runUp(client, patches, { ...options, inventoryPatches });
    } else if (options.command === "baseline") {
      await runBaseline(client, patches, { ...options, inventoryPatches });
    } else {
      throw new Error(`Unknown command: ${options.command}`);
    }
  });
}

module.exports = {
  MIGRATION_TABLE,
  IMMUTABLE_ONLY_PATCHES,
  applyPatch,
  buildStatuses,
  canonicalizeSqlForHash,
  immutableOnlyPatch,
  listPatches,
  validateSelectionAgainstInventory,
  parseArgs,
  recordMigration,
  resolvedStatuses,
  runUp,
  sha256Sql,
  sqlWithoutOuterTransaction,
  validateImmutableInventoryPath,
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
