import { describe, it, expect } from 'vitest';
import userService from './userService';
import { User } from '../types/user';

describe('userService', () => {
  it('findById returns an existing user', async () => {
    const user = await userService.findById(1);
    expect(user).toMatchObject<User>({ id: 1, name: 'John Doe', email: 'john@example.com' });
  });

  it('findById returns null for a missing user', async () => {
    expect(await userService.findById(99999)).toBeNull();
  });

  it('create assigns an incremental id and stores the user', async () => {
    const created = await userService.create({ name: 'Test User', email: 'test@example.com' });
    expect(created.id).toBeGreaterThanOrEqual(4);
    expect(created.name).toBe('Test User');
    expect(created.email).toBe('test@example.com');

    const fetched = await userService.findById(created.id);
    expect(fetched?.email).toBe('test@example.com');
  });

  it('update modifies only provided fields', async () => {
    const updated = await userService.update(2, { name: 'Jane Updated' });
    expect(updated?.name).toBe('Jane Updated');
    expect(updated?.email).toBe('jane@example.com');

    const missing = await userService.update(99999, { name: 'X' });
    expect(missing).toBeNull();
  });

  it('delete removes a user and returns false for missing ids', async () => {
    const created = await userService.create({ name: 'Temp', email: 'temp@example.com' });
    expect(await userService.delete(created.id)).toBe(true);
    expect(await userService.delete(created.id)).toBe(false);
    expect(await userService.findById(created.id)).toBeNull();
  });

  it('getAllUsers returns an array of users', () => {
    const users = userService.getAllUsers();
    expect(Array.isArray(users)).toBe(true);
    expect(users.length).toBeGreaterThan(0);
    users.forEach((u) => expect(typeof u.id).toBe('number'));
  });
});
