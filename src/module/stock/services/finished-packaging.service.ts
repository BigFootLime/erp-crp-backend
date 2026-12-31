import { renderFinishedPackagingLabels } from './finished-packaging-label-pdf';
import { HttpError } from '../../../utils/httpError';
import { readFinishedPackaging } from '../repository/finished-packaging.repository';
export { readHistoricalPackagingProposal } from '../repository/stock-historical-packaging.repository';
export { readFinishedPackaging, createFinishedPackaging, recordPackagingPrint, recordBrotherReceipt, voidFinishedPackaging } from '../repository/finished-packaging.repository';
export async function finishedPackagingLabels(lotId: string, packagingId: string): Promise<Buffer> {
    const data = await readFinishedPackaging(lotId), record = data.records.find(r => r.id === packagingId);
    if (!record || record.voided)
        throw new HttpError(404, 'PACKAGING_NOT_FOUND', 'Conditionnement introuvable ou annulé.');
    const label = (record.policy as {
        label?: typeof data.lot & {
            ofNumber: string;
        };
    }).label;
    if (!label)
        throw new HttpError(409, 'PACKAGING_LABEL_SNAPSHOT_MISSING', 'Le conditionnement ne possède pas d’identité figée pour ses étiquettes.');
    return renderFinishedPackagingLabels(record.id, label, record.portions);
}
