import { createHash } from 'node:crypto';

// Without a name, Postgres parses and plans every query again each time it
// runs. A named statement is prepared once per connection and then reused.
//
// The name comes from the SQL text, which holds only $1-style placeholders,
// never the values. Each connection keeps its named statements until it
// closes, and a list in a WHERE makes a new text for every length, so only the
// first MAX_NAMED_STATEMENTS texts get a name; the rest run unnamed, as before.
//
// Named statements need a real connection: a pooler that shares one between
// clients (PgBouncer in transaction mode) must support them.
export const MAX_NAMED_STATEMENTS = 500;

export function statementNames(
  max = MAX_NAMED_STATEMENTS,
): (query: { sql: string }) => string {
  const names = new Map<string, string>();
  return ({ sql }) => {
    const known = names.get(sql);
    if (known !== undefined) {
      return known;
    }
    if (names.size >= max) {
      // pg treats an empty name as unnamed.
      return '';
    }
    // 43 characters: Postgres cuts names off at 63 bytes.
    const name = createHash('sha256').update(sql).digest('base64url');
    names.set(sql, name);
    return name;
  };
}
