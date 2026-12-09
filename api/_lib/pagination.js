import { ApiError } from './errors.js';
import { parsePagination } from './validation.js';

/**
 * Execute a cursor-paginated Firestore query ordered by `orderField`.
 * Supports optional in-memory predicate `filterFn` when secondary filters are combined.
 */
export async function executeCursorQuery({
  collectionRef,
  orderField,
  orderDirection = 'asc',
  queryParams = {},
  whereClauses = [],
  filterFn = null
}) {
  const { limit, cursor } = parsePagination(queryParams);

  let q = collectionRef;
  for (const [field, op, value] of whereClauses) {
    q = q.where(field, op, value);
  }
  q = q.orderBy(orderField, orderDirection);

  if (cursor) {
    const cursorSnap = await collectionRef.doc(cursor).get();
    if (!cursorSnap.exists) {
      throw new ApiError(400, 'INVALID_CURSOR', `Pagination cursor "${cursor}" was not found.`);
    }
    q = q.startAfter(cursorSnap);
  }

  // Fetch limit + 1 when no in-memory filter is applied; fetch bounded window when filtering
  const fetchLimit = filterFn ? Math.min(limit * 4, 200) : limit + 1;
  const snap = await q.limit(fetchLimit).get();
  let items = snap.docs.map(d => d.data());

  if (filterFn) {
    items = items.filter(filterFn);
  }

  const hasMore = items.length > limit;
  const pageItems = hasMore ? items.slice(0, limit) : items;
  const nextCursor = hasMore && pageItems.length > 0
    ? pageItems[pageItems.length - 1][orderField] || snap.docs[pageItems.length - 1]?.id || null
    : null;

  return {
    items: pageItems,
    pagination: {
      limit,
      nextCursor,
      hasMore
    }
  };
}
