import {
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { GlobalHttpExceptionFilter } from './global-http-exception.filter';

describe('GlobalHttpExceptionFilter', () => {
  let filter: GlobalHttpExceptionFilter;
  let response: {
    headersSent: boolean;
    status: jest.Mock;
    json: jest.Mock;
    end: jest.Mock;
  };
  let request: { method: string; url: string; originalUrl: string };
  let host: ArgumentsHost;

  beforeEach(() => {
    filter = new GlobalHttpExceptionFilter();
    response = {
      headersSent: false,
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      end: jest.fn(),
    };
    request = { method: 'GET', url: '/api/test', originalUrl: '/api/test' };
    host = {
      switchToHttp: () => ({
        getResponse: () => response,
        getRequest: () => request,
      }),
    } as unknown as ArgumentsHost;
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('preserves the existing Nest HTTP exception status and response body', () => {
    const body = { statusCode: 404, message: 'Not found', error: 'Not Found' };

    filter.catch(new HttpException(body, HttpStatus.NOT_FOUND), host);

    expect(response.status).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
    expect(response.json).toHaveBeenCalledWith(body);
  });

  it('returns a generic 500 body without exposing internal error details', () => {
    filter.catch(new Error('database password leaked'), host);

    expect(response.status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(response.json).toHaveBeenCalledWith({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      message: 'Internal server error',
    });
    expect(JSON.stringify(response.json.mock.calls[0][0])).not.toContain(
      'database password leaked',
    );
  });

  it('does not attempt to write a response after headers have been sent', () => {
    response.headersSent = true;

    filter.catch(new Error('late failure'), host);

    expect(response.end).toHaveBeenCalledTimes(1);
    expect(response.status).not.toHaveBeenCalled();
    expect(response.json).not.toHaveBeenCalled();
  });
});
