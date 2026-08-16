import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Request, Response } from 'express';

// Field names redacted from logged request bodies/params, regardless of
// nesting depth. None of this project's current DTOs carry credentials, but
// redacting defensively costs nothing and avoids a future field (e.g. a
// payment card number) ending up in plaintext logs.
const SENSITIVE_KEYS = ['password', 'token', 'secret', 'apikey', 'authorization', 'cardnumber'];

function redact(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redact);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, val]) => [
        key,
        SENSITIVE_KEYS.includes(key.toLowerCase()) ? '[REDACTED]' : redact(val),
      ]),
    );
  }
  return value;
}

// Catches anything that reaches this point unhandled and gives it the same
// response shape as an anticipated error, instead of leaking Nest's bare
// default 500 with zero context. Already-anticipated exceptions (thrown
// deliberately in services, e.g. NotFoundException) pass through unchanged —
// this only tightens up the ones nobody anticipated, which previously read
// as opaque and unhelpful to both users and support (INVESTIGATION.md
// issue #8). Full error detail (stack trace, request params/body, etc.)
// only ever goes to the server log, tagged with an id the client can hand
// to support to look it up — it's never sent to the client. Logging
// params/body (redacted) is what makes an error like "failed processing
// productId 7 inside this order" traceable from the log alone, instead of
// only knowing which route was hit.
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('ExceptionsHandler');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      response.status(status).json(typeof body === 'string' ? { statusCode: status, message: body } : body);
      return;
    }

    const errorId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.logger.error(
      `[${errorId}] ${request.method} ${request.url} ` +
        `params=${JSON.stringify(redact(request.params))} body=${JSON.stringify(redact(request.body))} - ` +
        `${exception instanceof Error ? exception.stack : exception}`,
    );
    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      message: 'Internal server error',
      errorId,
    });
  }
}
