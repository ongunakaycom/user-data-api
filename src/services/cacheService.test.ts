import { describe, it, expect, beforeEach } from 'vitest';
import cacheService from './cacheService';
import { User } from '../types/user';

const testUser: User = { id: 7, name: 'Cache User', email: 'cache@example.com' };

beforeEach(() => {
  cacheService.clear();
});

describe('cacheService', () => {
  it('set then get returns the same user', () => {
    cacheService.set(testUser.id, testUser);
    expect(cacheService.get(testUser.id)).toEqual(testUser);
  });

  it('get returns undefined for a missing key', () => {
    expect(cacheService.get(99999)).toBeUndefined();
  });

  it('getOrSet caches the result of fetchFn', async () => {
    let calls = 0;
    const user = await cacheService.getOrSet(8, async () => {
      calls += 1;
      return { id: 8, name: 'Lazy', email: 'lazy@example.com' };
    });
    expect(user.name).toBe('Lazy');
    expect(calls).toBe(1);

    const cached = await cacheService.getOrSet(8, async () => {
      calls += 1;
      return { id: 8, name: 'Should not happen', email: 'x@example.com' };
    });
    expect(cached.name).toBe('Lazy');
    expect(calls).toBe(1);
  });

  it('clear removes all entries and resets stats', () => {
    cacheService.get(99999); // miss
    cacheService.set(1, testUser);
    cacheService.get(1); // hit
    cacheService.clear();
    const stats = cacheService.getStats();
    expect(stats.hits).toBe(0);
    expect(stats.misses).toBe(0);
    expect(stats.size).toBe(0);
    expect(cacheService.get(1)).toBeUndefined();
  });

  it('getStats tracks hits and misses', () => {
    cacheService.get(1); // miss
    cacheService.set(1, testUser);
    cacheService.get(1); // hit
    const stats = cacheService.getStats();
    expect(stats.misses).toBeGreaterThanOrEqual(1);
    expect(stats.hits).toBeGreaterThanOrEqual(1);
    expect(stats.size).toBe(1);
  });
});
