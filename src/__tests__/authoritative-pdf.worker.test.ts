import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  claim: vi.fn(),
  runClaimed: vi.fn(),
}));

vi.mock("../config/database", () => ({ default: { connect: mocks.connect, options: { max: 10 } } }));
vi.mock("../shared/authoritative-documents/authoritative-document.repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shared/authoritative-documents/authoritative-document.repository")>()),
  repoClaimAuthoritativePdfWork: mocks.claim,
}));
vi.mock("../shared/authoritative-documents/authoritative-document.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shared/authoritative-documents/authoritative-document.service")>()),
  runClaimedAuthoritativePdfArchive: mocks.runClaimed,
}));

import { AuthoritativePdfProducerRegistry } from "../shared/authoritative-documents/authoritative-document.service";
import { AUTHORITATIVE_PDF_QUEUE_CHANNEL } from "../shared/authoritative-documents/authoritative-document.repository";
import { runAuthoritativePdfArchiveWorkerOnce, startAuthoritativePdfArchiveMaintenance } from "../shared/authoritative-documents/authoritative-document.worker";

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("authoritative PDF archive worker", () => {
  it("continues to the next claimed job when one producer/archive job fails", async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() };
    const first = { outboxId: "11111111-1111-4111-8111-111111111111", archive: { id: "a" } };
    const second = { outboxId: "22222222-2222-4222-8222-222222222222", archive: { id: "b" } };
    mocks.connect.mockResolvedValue(client);
    mocks.claim.mockResolvedValue([first, second]);
    mocks.runClaimed.mockRejectedValueOnce(new Error("AUTHORITATIVE_PDF_NOT_PDF")).mockResolvedValueOnce(undefined);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(runAuthoritativePdfArchiveWorkerOnce(new AuthoritativePdfProducerRegistry(), "test-worker")).resolves.toBe(2);

    expect(mocks.runClaimed).toHaveBeenCalledTimes(2);
    expect(mocks.runClaimed).toHaveBeenNthCalledWith(1, first, expect.any(AuthoritativePdfProducerRegistry));
    expect(mocks.runClaimed).toHaveBeenNthCalledWith(2, second, expect.any(AuthoritativePdfProducerRegistry));
    expect(client.query).toHaveBeenNthCalledWith(1, "BEGIN");
    expect(client.query).toHaveBeenNthCalledWith(2, "COMMIT");
    expect(client.release).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"failed":1'));
  });

  it("wakes on outbox notifications and falls back to polling after losing the listener", async () => {
    vi.useFakeTimers();
    vi.stubEnv("CERP_AUTHORITATIVE_PDF_ARCHIVE_INTERVAL_MS", "5000");
    const makeSession = () => Object.assign(new EventEmitter(), {
      query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn(),
    });
    const firstListener = makeSession();
    const secondListener = makeSession();
    const workerSession = makeSession();
    mocks.connect.mockResolvedValue(workerSession).mockResolvedValueOnce(firstListener);
    mocks.claim.mockResolvedValue([]);

    const stop = startAuthoritativePdfArchiveMaintenance();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(firstListener.query).toHaveBeenCalledWith(`LISTEN ${AUTHORITATIVE_PDF_QUEUE_CHANNEL}`);
      const initialClaims = mocks.claim.mock.calls.length;
      expect(initialClaims).toBeGreaterThan(0);
      firstListener.emit("notification", { channel: "unrelated" });
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.claim).toHaveBeenCalledTimes(initialClaims);
      firstListener.emit("notification", { channel: AUTHORITATIVE_PDF_QUEUE_CHANNEL });
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.claim).toHaveBeenCalledTimes(initialClaims + 1);
      firstListener.emit("end");
      expect(firstListener.release).toHaveBeenCalledWith(true);
      mocks.connect.mockResolvedValueOnce(secondListener);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(secondListener.query).toHaveBeenCalledWith(`LISTEN ${AUTHORITATIVE_PDF_QUEUE_CHANNEL}`);
      expect(mocks.claim.mock.calls.length).toBeGreaterThan(initialClaims + 1);
    } finally {
      await stop();
    }
    expect(secondListener.release).toHaveBeenCalledWith(true);
    expect(secondListener.listenerCount("notification")).toBe(0);
  });
});
