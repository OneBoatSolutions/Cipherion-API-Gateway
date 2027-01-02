import { Controller, Get, Req, Res } from '@nestjs/common';
import {
  ApiFoundResponse,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { APIError } from 'better-auth/api';
import { fromNodeHeaders } from 'better-auth/node';
import { auth } from '../auth.js';
import { clientIp } from '../lib/client-ip.js';
import { Public } from './decorators/public.decorator.js';
import {
  BEGIN_PATH,
  bindCode,
  DESKTOP_PROVIDERS,
  errorCode,
  FINISH_PATH,
  firstBegin,
  isFlowId,
  loopbackUrl,
  messagePage,
  newFlowId,
  PAGE_HEADERS,
  parseStartQuery,
  readFlow,
  saveFlow,
  socialOrigin,
  takeFlow,
  tooManyStarts,
} from './desktop-sign-in.js';
import { socialProviders } from './social-providers.js';

const RANDOM_43 = '^[A-Za-z0-9_-]{43}$';
const HTML_PAGE = { 'text/html': { schema: { type: 'string' } } };
const FLOW_QUERY = ApiQuery({
  name: 'flow',
  required: true,
  description: 'The flow id from the previous redirect',
  schema: { type: 'string', pattern: RANDOM_43 },
});
const EXPIRED_PAGE = ApiResponse({
  status: 400,
  description: 'An HTML page: the flow is unknown, expired or already used',
  content: HTML_PAGE,
});
const BUSY_PAGE = ApiResponse({
  status: 503,
  description: 'An HTML page: Redis or the database is unavailable',
  content: HTML_PAGE,
});

const EXPIRED = messagePage(
  'This sign-in link has expired',
  'Go back to CipSeQ and choose Google or GitHub again.',
);
const BAD_LINK = messagePage(
  'This sign-in link is not valid',
  'Start the sign-in from the CipSeQ app.',
);
const BUSY = messagePage(
  'Sign-in is unavailable',
  'Please try again in a few minutes.',
);
const TOO_MANY = messagePage(
  'Too many sign-in attempts',
  'Wait a minute, then try again from the CipSeQ app.',
);

type Query = Record<string, unknown>;

// The browser half of Google and GitHub sign-in for the desktop agent. The flow
// and its checks are described in desktop-sign-in.ts. These routes are more
// specific than AuthController's wildcard, so Fastify matches them first.
@ApiTags('auth')
@Public()
@Controller('auth/desktop')
export class DesktopSignInController {
  // Opened by the agent in the user's browser.
  @ApiOperation({
    summary: 'Desktop agent: start Google or GitHub sign-in',
    description:
      'Opened by the CipSeQ desktop agent in the browser, never called by code. Keeps the flow in Redis for 10 minutes and redirects to `/auth/desktop/begin`. OAuth for native apps (RFC 8252) with PKCE: the agent later redeems the code with `POST /auth/one-time-token/verify` and its `verifier`. 20 starts a minute per IP.',
  })
  @ApiQuery({
    name: 'provider',
    required: true,
    enum: DESKTOP_PROVIDERS,
    description: 'Only a provider configured on this gateway',
  })
  @ApiQuery({
    name: 'port',
    required: true,
    schema: { type: 'integer', minimum: 1024, maximum: 65535 },
    description: "The agent's loopback port on 127.0.0.1",
  })
  @ApiQuery({
    name: 'state',
    required: true,
    schema: { type: 'string', pattern: RANDOM_43 },
    description: '32 random bytes in base64url, echoed back to the agent',
  })
  @ApiQuery({
    name: 'challenge',
    required: true,
    schema: { type: 'string', pattern: RANDOM_43 },
    description: "The S256 PKCE challenge of the agent's verifier",
  })
  @ApiQuery({
    name: 'challenge_method',
    required: false,
    enum: ['S256'],
    description: 'Only S256. The default',
  })
  @ApiFoundResponse({ description: 'Redirects to `/auth/desktop/begin`' })
  @ApiResponse({
    status: 400,
    description:
      'An HTML page: the link is malformed or the provider is not configured',
    content: HTML_PAGE,
  })
  @ApiResponse({
    status: 429,
    description: 'An HTML page: too many starts from this IP',
    content: HTML_PAGE,
  })
  @BUSY_PAGE
  @Get('start')
  async start(
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    await answer(reply, async () => {
      if (
        await tooManyStarts(clientIp(req.headers['x-forwarded-for'], req.ip))
      ) {
        return page(reply, 429, TOO_MANY);
      }
      const enabled = Object.keys(socialProviders());
      const query = parseStartQuery(req.query as Query, enabled);
      if (!query) {
        return page(reply, 400, BAD_LINK);
      }
      const flowId = newFlowId();
      await saveFlow(flowId, { ...query, createdAt: Date.now() });
      redirect(reply, `${socialOrigin()}${BEGIN_PATH}?flow=${flowId}`);
    });
  }

  // On the origin the provider returns to, so the state cookie is set there.
  @ApiOperation({
    summary: 'Desktop agent: go to Google or GitHub',
    description:
      'Served on `SOCIAL_REDIRECT_BASE_URL` (else `BETTER_AUTH_URL`), so the OAuth state cookie is set on the host the provider returns to. Once per flow.',
  })
  @FLOW_QUERY
  @ApiFoundResponse({
    description: 'Sets the OAuth state cookie and redirects to the provider',
  })
  @EXPIRED_PAGE
  @BUSY_PAGE
  @Get('begin')
  async begin(
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    await answer(reply, async () => {
      const flowId = (req.query as Query).flow;
      const flow = isFlowId(flowId) ? await readFlow(flowId) : undefined;
      if (!isFlowId(flowId) || !flow || !(await firstBegin(flowId))) {
        return page(reply, 400, EXPIRED);
      }
      const back = `${FINISH_PATH}?flow=${flowId}`;
      const { headers, response } = await auth.api.signInSocial({
        body: {
          provider: flow.provider,
          callbackURL: back,
          errorCallbackURL: back,
          disableRedirect: true,
        },
        headers: fromNodeHeaders(req.headers),
        returnHeaders: true,
      });
      if (!response?.url) {
        return page(reply, 503, BUSY);
      }
      const cookies = headers.getSetCookie();
      if (cookies.length > 0) {
        reply.header('set-cookie', cookies);
      }
      redirect(reply, response.url);
    });
  }

  // Where Better Auth sends the browser after Google or GitHub, on success
  // (with the new session cookie) or failure (with `error`).
  @ApiOperation({
    summary: 'Desktop agent: hand the sign-in back to the agent',
    description:
      "Where Better Auth sends the browser after the provider. Takes the flow once, makes a one-time code for a session newer than the flow, clears the browser's session cookie, and redirects to the agent.",
  })
  @FLOW_QUERY
  @ApiQuery({
    name: 'error',
    required: false,
    schema: { type: 'string' },
    description:
      'Set by Better Auth when the provider sign-in failed. Passed on to the agent only if it looks like an error code (`^[a-z0-9_]{1,64}$`), else as `sign_in_failed`',
  })
  @ApiFoundResponse({
    description:
      'Redirects to `http://127.0.0.1:<port>/callback?code=…&state=…`, or `?error=…&state=…`',
  })
  @EXPIRED_PAGE
  @BUSY_PAGE
  @Get('finish')
  async finish(
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    await answer(reply, async () => {
      const query = req.query as Query;
      const flow = isFlowId(query.flow)
        ? await takeFlow(query.flow)
        : undefined;
      if (!flow) {
        return page(reply, 400, EXPIRED);
      }
      if (query.error !== undefined) {
        return redirect(
          reply,
          loopbackUrl(flow, { error: errorCode(query.error) }),
        );
      }

      const headers = fromNodeHeaders(req.headers);
      const signedIn = await auth.api.getSession({ headers });
      // Only a session this sign-in made: never one the browser already had,
      // for example a dashboard session left open when the provider failed.
      if (
        !signedIn ||
        new Date(signedIn.session.createdAt).getTime() < flow.createdAt
      ) {
        return redirect(reply, loopbackUrl(flow, { error: 'sign_in_failed' }));
      }

      const { token } = await auth.api.generateOneTimeToken({ headers });
      await bindCode(token, flow.challenge);
      // The agent holds the session from here on; the browser keeps no copy.
      reply.header('set-cookie', await expiredSessionCookie());
      redirect(reply, loopbackUrl(flow, { code: token }));
    });
  }
}

function redirect(reply: FastifyReply, location: string): void {
  reply
    .status(302)
    .header('location', location)
    .header('cache-control', 'no-store')
    .header('referrer-policy', 'no-referrer')
    .send();
}

function page(reply: FastifyReply, status: number, html: string): void {
  reply.status(status).headers(PAGE_HEADERS).send(html);
}

// Redis or the database being down is a page, not a stack trace. Anything
// unexpected is still thrown, so Nest logs it and answers 500.
async function answer(
  reply: FastifyReply,
  handle: () => Promise<void>,
): Promise<void> {
  try {
    await handle();
  } catch (error) {
    if (error instanceof APIError && error.statusCode === 503) {
      return page(reply, 503, BUSY);
    }
    if (error instanceof APIError && error.statusCode < 500) {
      return page(reply, 400, BAD_LINK);
    }
    throw error;
  }
}

async function expiredSessionCookie(): Promise<string> {
  const { name, attributes } = (await auth.$context).authCookies.sessionToken;
  const parts = [`${name}=`, 'Max-Age=0', `Path=${attributes.path ?? '/'}`];
  if (attributes.domain) {
    parts.push(`Domain=${attributes.domain}`);
  }
  if (attributes.secure || name.startsWith('__Secure-')) {
    parts.push('Secure');
  }
  parts.push('HttpOnly');
  if (attributes.sameSite) {
    const sameSite = String(attributes.sameSite);
    parts.push(`SameSite=${sameSite[0].toUpperCase()}${sameSite.slice(1)}`);
  }
  return parts.join('; ');
}
