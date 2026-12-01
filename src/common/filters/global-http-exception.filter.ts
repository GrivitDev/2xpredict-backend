import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

/**
 * Keeps expected Nest HTTP errors compatible with the existing API contract,
 * while preventing unhandled server errors from exposing internal details.
 */
@Injectable()
@Catch()
export class GlobalHttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalHttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const request = http.getRequest<Request>();

    if (response.headersSent) {
      response.end();
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const exceptionResponse = exception.getResponse();

      if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
        this.logger.error(
          `HTTP ${status} ${request.method} ${request.originalUrl || request.url}`,
          exception.stack,
        );
      }

      response.status(status).json(exceptionResponse);
      return;
    }

    const error =
      exception instanceof Error
        ? exception
        : new Error(typeof exception === 'string' ? exception : 'Unknown error');

    this.logger.error(
      `Unhandled exception ${request.method} ${request.originalUrl || request.url}`,
      error.stack,
    );

    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      message: 'Internal server error',
    });
  }
}
