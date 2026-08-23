export const LEDGER_PAGE_SIZE = 50;

export type LedgerPage<T> = {
  items: T[];
  page: number;
  pages: number;
  total: number;
  start: number;
  end: number;
};

function checkedPageSize(pageSize: number): number {
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0 || pageSize > 200) {
    throw new Error("El tamaño de página del ledger debe estar entre 1 y 200");
  }
  return pageSize;
}

/** Bounded chronological page for an already ordered report result. */
export function forwardLedgerPage<T>(values: readonly T[], requestedPage: number, pageSize = LEDGER_PAGE_SIZE): LedgerPage<T> {
  const size = checkedPageSize(pageSize);
  const pages = Math.max(1, Math.ceil(values.length / size));
  const page = Math.min(Math.max(0, Number.isSafeInteger(requestedPage) ? requestedPage : 0), pages - 1);
  const offset = page * size;
  const items = values.slice(offset, offset + size);
  return {
    items,
    page,
    pages,
    total: values.length,
    start: items.length === 0 ? 0 : offset + 1,
    end: offset + items.length,
  };
}

/**
 * Scans append-ordered activity once and retains only the requested newest-first
 * page. It never clones the complete visible history.
 */
export function newestLedgerPage<T>(
  values: readonly T[],
  matches: (value: T) => boolean,
  requestedPage: number,
  pageSize = LEDGER_PAGE_SIZE,
): LedgerPage<T> {
  const size = checkedPageSize(pageSize);
  const safeRequested = Math.max(0, Number.isSafeInteger(requestedPage) ? requestedPage : 0);
  const collect = (page: number) => {
    const offset = page * size;
    const items: T[] = [];
    let total = 0;
    for (let index = values.length - 1; index >= 0; index -= 1) {
      const value = values[index];
      if (!matches(value)) continue;
      if (total >= offset && items.length < size) items.push(value);
      total += 1;
    }
    return { items, total };
  };
  let collected = collect(safeRequested);
  const pages = Math.max(1, Math.ceil(collected.total / size));
  const page = Math.min(safeRequested, pages - 1);
  if (page !== safeRequested) collected = collect(page);
  const offset = page * size;
  return {
    items: collected.items,
    page,
    pages,
    total: collected.total,
    start: collected.items.length === 0 ? 0 : offset + 1,
    end: offset + collected.items.length,
  };
}

/** Finds the bounded newest-first page that contains a drill-down target. */
export function newestLedgerPageFor<T>(
  values: readonly T[],
  matches: (value: T) => boolean,
  isTarget: (value: T) => boolean,
  pageSize = LEDGER_PAGE_SIZE,
): number | null {
  const size = checkedPageSize(pageSize);
  let visibleBefore = 0;
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index];
    if (!matches(value)) continue;
    if (isTarget(value)) return Math.floor(visibleBefore / size);
    visibleBefore += 1;
  }
  return null;
}
