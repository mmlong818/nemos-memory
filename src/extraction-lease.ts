import type { Storage } from "./storage.js";

const EXTRACTION_LEASE_TTL_MS = 30_000;
const EXTRACTION_LEASE_RENEW_MS = 10_000;

export interface ExtractionLeaseGuard {
  assertOwned(): void;
  release(): void;
}

export function acquireExtractionLease(
  storage: Storage,
  tenantId: string,
  userId: string,
  eventId: string,
  owner: string,
): ExtractionLeaseGuard {
  const now = new Date();
  const acquired = storage.tryAcquireExtractionLease(
    tenantId,
    userId,
    eventId,
    owner,
    new Date(now.getTime() + EXTRACTION_LEASE_TTL_MS).toISOString(),
    now.toISOString(),
  );
  if (!acquired) throw new Error(`[nemos] extraction already in progress: ${eventId}`);

  let released = false;
  let lost = false;
  const renew = (): boolean => {
    if (released || lost) return false;
    const ok = storage.renewExtractionLease(
      tenantId,
      userId,
      eventId,
      owner,
      new Date(Date.now() + EXTRACTION_LEASE_TTL_MS).toISOString(),
    );
    if (!ok) lost = true;
    return ok;
  };
  const timer = setInterval(() => {
    try {
      renew();
    } catch {
      lost = true;
    }
  }, EXTRACTION_LEASE_RENEW_MS);
  timer.unref();

  return {
    assertOwned(): void {
      if (!renew()) throw new Error(`[nemos] extraction lease lost: ${eventId}`);
    },
    release(): void {
      if (released) return;
      released = true;
      clearInterval(timer);
      storage.releaseExtractionLease(tenantId, userId, eventId, owner);
    },
  };
}
