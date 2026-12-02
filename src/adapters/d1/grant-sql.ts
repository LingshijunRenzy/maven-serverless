export function deployGrantConditionSql(): string {
  return `EXISTS (
    SELECT 1
    FROM tokens t
    WHERE t.id = ?
      AND (
        t.role = 'admin'
        OR EXISTS (
          SELECT 1
          FROM grants g
          WHERE g.token_id = t.id
            AND g.repository_id = ?
            AND g.capability = ?
            AND (
              g.prefix = ''
              OR ? = g.prefix
              OR substr(?, 1, length(g.prefix) + 1) = g.prefix || '/'
            )
        )
      )
  )`;
}
