import { SportsCollectionLaneWorkerService } from './sports-collection-lane-worker.service';

describe('SportsCollectionLaneWorkerService retry policy', () => {
  // The retry-policy helpers are private implementation details; exercise
  // them through a test-only structural view rather than widening production API.
  const service = Object.create(SportsCollectionLaneWorkerService.prototype) as any;

  it('retries ESPN 404 responses for match Summary jobs', () => {
    expect(
      service.isPermanentError(
        { statusCode: 404, message: 'Summary not published yet' },
        { scope: { operation: 'SUMMARY_REFRESH' } },
      ),
    ).toBe(false);
  });

  it('treats unrelated 404 responses and HTTP 410 as terminal', () => {
    expect(
      service.isPermanentError(
        { statusCode: 404 },
        { scope: { operation: 'LEAGUE_DETAILS' } },
      ),
    ).toBe(true);
    expect(
      service.isPermanentError(
        { statusCode: 410 },
        { scope: { operation: 'SUMMARY_REFRESH' } },
      ),
    ).toBe(true);
  });

  it('recognizes provider quota errors without treating them as failed attempts', () => {
    expect(
      service.isQuotaExceeded({ name: 'SportsProviderQuotaExceededError' }),
    ).toBe(true);
    expect(service.isQuotaExceeded(new Error('Temporary network failure'))).toBe(false);
  });
});


