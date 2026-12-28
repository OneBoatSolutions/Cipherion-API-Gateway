import { statementNames } from './statement-names.js';

describe('statementNames', () => {
  it('gives the same SQL the same name, and other SQL another', () => {
    const name = statementNames();
    const first = name({ sql: 'SELECT $1' });
    expect(name({ sql: 'SELECT $1' })).toBe(first);
    expect(name({ sql: 'SELECT $1, $2' })).not.toBe(first);
  });

  it("fits in Postgres's 63 bytes, however long the SQL is", () => {
    const name = statementNames()({ sql: 'SELECT '.repeat(1000) });
    expect(name.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63);
  });

  it('stops naming new statements at the maximum, and keeps the known ones', () => {
    const name = statementNames(2);
    const first = name({ sql: 'a' });
    name({ sql: 'b' });
    expect(name({ sql: 'c' })).toBe('');
    expect(name({ sql: 'a' })).toBe(first);
  });
});
