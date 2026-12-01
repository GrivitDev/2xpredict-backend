import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import helmet from 'helmet';

import { AppModule } from './app.module';
import { realtimeCorsOptions } from './realtime/realtime-cors';

import {
  createHttpCompressionMiddleware,
  isHttpCompressionEnabled,
} from './system-monitor/http-compression';

import { httpDeliveryByteCounterMiddleware } from './system-monitor/http-delivery-byte-counter.middleware';
import { GlobalHttpExceptionFilter } from './common/filters/global-http-exception.filter';

const DEFAULT_FRONTEND_URL = 'https://www.2xpredict.com';

function normalizeFrontendUrl(logger: Logger): void {
  const configuredUrl =
    process.env.FRONTEND_URL?.trim() || DEFAULT_FRONTEND_URL;

  try {
    const url = new URL(configuredUrl);

    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new Error('FRONTEND_URL must use HTTP or HTTPS.');
    }

    const isLocalhost = [
      'localhost',
      '127.0.0.1',
      '::1',
      '[::1]',
    ].includes(url.hostname.toLowerCase());

    if (
      process.env.NODE_ENV === 'production' &&
      (url.protocol !== 'https:' || isLocalhost)
    ) {
      logger.warn(
        'Invalid production FRONTEND_URL detected. Using the canonical production frontend URL.',
      );

      process.env.FRONTEND_URL = DEFAULT_FRONTEND_URL;
      return;
    }

    process.env.FRONTEND_URL = url.origin;
  } catch {
    logger.warn(
      'Invalid FRONTEND_URL detected. Using the canonical production frontend URL.',
    );

    process.env.FRONTEND_URL = DEFAULT_FRONTEND_URL;
  }
}

function configureTrustProxy(app: INestApplication): void {
  const trustProxyHopsValue = process.env.TRUST_PROXY_HOPS;

  if (trustProxyHopsValue === undefined) {
    return;
  }

  const trustProxyHops = Number(trustProxyHopsValue);

  if (
    !Number.isInteger(trustProxyHops) ||
    trustProxyHops < 0 ||
    trustProxyHops > 5
  ) {
    throw new Error('TRUST_PROXY_HOPS must be an integer from 0 to 5.');
  }

  app.getHttpAdapter().getInstance().set('trust proxy', trustProxyHops);
}

function getValidatedPort(): number {
  const portValue = process.env.PORT ?? '5000';
  const port = Number(portValue);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be a valid TCP port number.');
  }

  return port;
}

async function bootstrap(): Promise<void> {
  const logger = new Logger('Bootstrap');

  // Nest loads ConfigModule and environment files during application creation.
  const app = await NestFactory.create(AppModule, {
    rawBody: true,
  });

  // Normalize environment-dependent settings after ConfigModule initialization.
  normalizeFrontendUrl(logger);

  configureTrustProxy(app);

  // Count outgoing response bytes without retaining response bodies.
  app.use(httpDeliveryByteCounterMiddleware);

  // Compress eligible HTTP responses while excluding live event streams.
  if (isHttpCompressionEnabled(process.env.HTTP_COMPRESSION_ENABLED)) {
    app.use(createHttpCompressionMiddleware());
    logger.log('HTTP response compression enabled.');
  } else {
    logger.log('HTTP response compression disabled.');
  }

  // Shared HTTP and Socket.IO origin configuration.
  app.enableCors(realtimeCorsOptions);

  // Apply security headers and remove Express's identifying response header.
  app.use(helmet());
  app.getHttpAdapter().getInstance().disable('x-powered-by');

  // All REST endpoints are served under /api.
  app.setGlobalPrefix('api');

  // Keep exception responses consistent and prevent internal errors leaking.
  app.useGlobalFilters(new GlobalHttpExceptionFilter());

  // Global request validation and transformation.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
    }),
  );

  const port = getValidatedPort();

  await app.listen(port, '0.0.0.0');

  logger.log(`Backend listening on port ${port}`);
}

void bootstrap().catch((error: unknown) => {
  const logger = new Logger('Bootstrap');

  logger.error(
    error instanceof Error ? error.stack : String(error),
  );

  process.exitCode = 1;
});

