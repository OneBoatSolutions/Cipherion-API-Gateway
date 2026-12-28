// NestJS Observe (tracing) wraps every provider and records every database
// query, about a third of the CPU of GET /workspace, and without both keys it
// sends nothing. So it's loaded only when both are set: its own `enabled: false`
// still leaves part of that cost.
export function observeKeys(
  env: NodeJS.ProcessEnv = process.env,
): { appKey: string; appSecret: string } | null {
  const appKey = env.OBSERVE_APP_KEY?.trim();
  const appSecret = env.OBSERVE_APP_SECRET?.trim();
  return appKey && appSecret ? { appKey, appSecret } : null;
}
