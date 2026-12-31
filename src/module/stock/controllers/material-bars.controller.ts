import { asyncHandler } from '../../../utils/asyncHandler';
import { roleHasStockCapability } from '../domain/stock-rbac';
import { requestHasGrantedAccountModuleAccess } from '../../access-control/context/account-module-access.context';
import { barHoldCommand, barIsolationCommand, barIsolationLot, barReturnCommand, barReturnLookup, barReturnPdfQuery, barReturnPlaceQuery, materialBarBatchParams, materialBarInventoryCommand } from '../validators/material-bars.validators';
import { postBarHold, postBarIsolation, readBarIsolation, findReturnBar, findReturnLocation, returnedBarPdf, postBarReturn, readMaterialBarInventory, confirmMaterialBarInventory } from '../services/material-bars.service';

export const getBarIsolation = asyncHandler(async (req, res) => {
  const grant = requestHasGrantedAccountModuleAccess(req);
  const role = req.user?.role;
  const data = await readBarIsolation(barIsolationLot.parse(req.params).id);
  res.json({ ...data, canMove: grant || (roleHasStockCapability(role, 'movement_create') && roleHasStockCapability(role, 'movement_post')),
    canReleaseReservation: grant || roleHasStockCapability(role, 'reservation_manage'),
    canDecide: grant || roleHasStockCapability(role, 'lot_quality') });
});

export const decideBarHold = asyncHandler(async (req, res) => {
  const result = await postBarHold(barIsolationLot.parse(req.params).id, barHoldCommand.parse(req.body), {
    user_id: req.user!.id, ip: req.ip ?? null, user_agent: req.get('user-agent') ?? null,
    device_type: null, os: null, browser: null, path: req.originalUrl ?? null,
    page_key: req.get('x-page-key') ?? null, client_session_id: req.get('x-client-session-id') ?? null,
  }, requestHasGrantedAccountModuleAccess(req) || roleHasStockCapability(req.user?.role, 'reservation_manage'));
  res.status(result.replayed ? 200 : 201).json(result);
});

export const moveIsolatedBar = asyncHandler(async (req, res) => {
  const result = await postBarIsolation(barIsolationLot.parse(req.params).id, barIsolationCommand.parse(req.body), {
    user_id: req.user!.id, ip: req.ip ?? null, user_agent: req.get('user-agent') ?? null,
    device_type: null, os: null, browser: null, path: req.originalUrl ?? null,
    page_key: req.get('x-page-key') ?? null, client_session_id: req.get('x-client-session-id') ?? null,
  }, requestHasGrantedAccountModuleAccess(req) || roleHasStockCapability(req.user?.role, 'reservation_manage'));
  res.status(result.replayed ? 200 : 201).json(result);
});

export const getReturnBar = asyncHandler(async (req, res) => {
  const { code } = barReturnLookup.parse(req.query);
  res.json(await findReturnBar(code));
});

export const getReturnLocation = asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await findReturnLocation(barReturnPlaceQuery.parse(req.query)));
});

export const getReturnLabelPdf = asyncHandler(async (req, res) => {
  const { pdf, code } = await returnedBarPdf(barReturnPdfQuery.parse(req.query), {
    user_id: req.user!.id,
    role: typeof req.user?.role === 'string' ? req.user.role : null,
    request_id: req.requestId ?? null,
    correlation_id: req.correlationId ?? null,
  });
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.attachment('etiquette-' + code.replace(/[^A-Z0-9_-]/gi, '_') + '.pdf').type('application/pdf').send(pdf);
});

export const returnMaterialBar = asyncHandler(async (req, res) => {
  const result = await postBarReturn(barReturnCommand.parse(req.body), {
    user_id: req.user!.id, ip: req.ip ?? null, user_agent: req.get('user-agent') ?? null,
    device_type: null, os: null, browser: null, path: req.originalUrl ?? null,
    page_key: req.get('x-page-key') ?? null, client_session_id: req.get('x-client-session-id') ?? null,
  });
  res.status(result.replayed ? 200 : 201).json(result);
});

export const getMaterialBarInventory = asyncHandler(async (req, res) => {
  const { batchId } = materialBarBatchParams.parse(req.params);
  res.json({ ...await readMaterialBarInventory(batchId), canConfirm: requestHasGrantedAccountModuleAccess(req)
    || roleHasStockCapability(req.user?.role, 'inventory_approve') });
});
export const putMaterialBarInventory = asyncHandler(async (req, res) => {
  const { batchId } = materialBarBatchParams.parse(req.params);
  const body = materialBarInventoryCommand.parse(req.body);
  const result = await confirmMaterialBarInventory(batchId, body, {
    user_id: req.user!.id, ip: req.ip ?? null, user_agent: req.get('user-agent') ?? null,
    device_type: null, os: null, browser: null, path: req.originalUrl ?? null,
    page_key: req.get('x-page-key') ?? null, client_session_id: req.get('x-client-session-id') ?? null,
  });
  res.status(result.replayed ? 200 : 201).json(result);
});
