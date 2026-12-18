import type { FastifyInstance } from 'fastify';
import { CapacityExceeded } from '../capacity.ts';
import { isPoolTimeout } from '../db.ts';
import {
  RestoreGenerationConflict,
  RestoreInputError,
  RestoreUnsupportedRecordError,
  RestoreVersionConflict,
} from '../restoreGeneration.ts';
import { fail, RequestDenied } from './response.ts';
import { InvalidInput } from './input.ts';

export function registerErrors(app: FastifyInstance) {
  app.setNotFoundHandler((_request, reply) => fail(reply, 404, 'not found'));

  app.setErrorHandler<Error & { code?: string }>((error, request, res) => {
    if (res.raw.headersSent) return res.raw.destroy();
    if (error instanceof RequestDenied) return fail(res, error.statusCode, error.message, error.extra);
    if (error instanceof CapacityExceeded || isPoolTimeout(error)) {
      res.header('Retry-After', '1');
      if (!request.raw.complete) res.header('Connection', 'close');
      return fail(res, 503, 'service busy; try again shortly');
    }
    if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      res.header('Connection', 'close');
      return fail(res, 413, 'request body too large');
    }
    if (error instanceof InvalidInput) return fail(res, error.status, error.message, { code: error.apiCode });
    if (error.code === 'FST_ERR_VALIDATION') return fail(res, 400, 'invalid request parameters');
    if (error.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || error.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
      return fail(res, 400, 'request body is not valid JSON');
    }
    if (error.code === 'FST_ERR_CTP_INVALID_CONTENT_LENGTH') return fail(res, 400, 'invalid content length');
    if (error.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') return fail(res, 415, 'invalid media type');
    if (error instanceof RestoreGenerationConflict) {
      return fail(res, 409, 'restore generation mismatch');
    }
    // The account was replaced from a backup, or another write landed between this
    // caller's read and its restore. Both are retryable; the message says which.
    if (error instanceof RestoreVersionConflict) {
      return fail(res, 409, 'restore version mismatch');
    }
    if (error instanceof RestoreUnsupportedRecordError) {
      return fail(res, 409, error.message);
    }
    if (error instanceof RestoreInputError) {
      return fail(res, 400, error.message);
    }
    // Log the whole thing, answer with nothing. A thrown driver or DNS error
    // carries hostnames, database names and query fragments — useful to us,
    // reconnaissance to a caller. The audit's example was a malformed uuid that
    // reached Postgres and echoed "invalid input syntax for type uuid" back.
    console.error('[hrt] unhandled request error:', error);
    return fail(res, 500, 'internal error');
  });
}
