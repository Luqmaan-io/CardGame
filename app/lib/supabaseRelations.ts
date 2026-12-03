/**
 * Helpers for reading Supabase embedded relations.
 *
 * `select('a, profiles(b, c)')` returns a single object at runtime when the
 * foreign key makes the relation to-one, but supabase-js types the field as an
 * array because it cannot tell to-one from to-many without generated database
 * types. Narrowing with a cast hides genuine shape mismatches, so normalise
 * instead and accept either shape.
 */

/** The related row, whether Supabase handed back an object, an array or null. */
export function firstRelated<T>(related: unknown): T | null {
  if (related == null) return null;
  if (Array.isArray(related)) {
    return (related.length > 0 ? (related[0] as T) : null);
  }
  return related as T;
}

/** The related rows as an array, whether Supabase handed back one or many. */
export function allRelated<T>(related: unknown): T[] {
  if (related == null) return [];
  return Array.isArray(related) ? (related as T[]) : [related as T];
}
