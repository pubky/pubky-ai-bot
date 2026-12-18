/** pg.Pool / PoolClient compatible query surface — Kit does not import `pg`. */
export type Queryable = {
  query: (
    queryText: string,
    values?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};
