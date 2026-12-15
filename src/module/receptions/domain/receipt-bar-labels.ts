export type MaterialBarLabelGroup = {
  batchId: string;
  bars: Array<{ id: string; code: string; lengthMm: number }>;
  lotStatus: string | null;
};

export type ReceiptEffects = {
  idempotent_replay: boolean;
  materialBarLabels?: MaterialBarLabelGroup[];
};

// Capture only in memory. The response stored for idempotency never contains
// print jobs. A replay skips the command callback, including on earlier clients.
export type OnReceiptApplied = (groups: MaterialBarLabelGroup[]) => void;

export async function withReceiptBarLabels<T extends object>(
  run: (applied: OnReceiptApplied) => Promise<T>,
): Promise<T & ReceiptEffects> {
  let groups: MaterialBarLabelGroup[] | undefined;
  const result = await run(created => { groups = created; });
  return {
    ...result,
    idempotent_replay: groups === undefined,
    ...(groups?.length ? { materialBarLabels: groups } : {}),
  };
}
