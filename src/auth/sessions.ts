import { auth } from '../auth.js';

// Ends every session of the user except the one making the request, the same
// way Better Auth's revoke-other-sessions does: through its adapter, so the
// Redis copy goes with the database row and the session stops working at once.
// Returns how many were ended.
export async function signOutOtherSessions(
  userId: string,
  currentToken: string,
): Promise<number> {
  const { internalAdapter } = await auth.$context;
  const others = (await internalAdapter.listSessions(userId)).filter(
    (session) =>
      session.token !== currentToken && session.expiresAt > new Date(),
  );
  for (const session of others) {
    await internalAdapter.deleteSession(session.token);
  }
  return others.length;
}
