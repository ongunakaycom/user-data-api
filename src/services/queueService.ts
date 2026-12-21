import { User } from '../types/user';
import userService from './userService';

type QueueTask = {
  id: number;
  resolve: (value: User | null) => void;
  reject: (reason?: any) => void;
};

const MAX_QUEUE_LENGTH = 1000;

class QueueService {
  private queue: QueueTask[] = [];
  private isProcessing: boolean = false;

  async addToQueue(id: number): Promise<User | null> {
    if (this.queue.length >= MAX_QUEUE_LENGTH) {
      return Promise.reject(new Error('Queue full'));
    }

    return new Promise((resolve, reject) => {
      this.queue.push({ id, resolve, reject });
      this.processQueue();
    });
  }

  private async processQueue(): Promise<void> {
    if (this.isProcessing || this.queue.length === 0) {
      return;
    }

    this.isProcessing = true;

    try {
      while (this.queue.length > 0) {
        const task = this.queue.shift();
        if (task) {
          try {
            const user = await userService.findById(task.id);
            task.resolve(user);
          } catch (error) {
            task.reject(error);
          }
        }
      }
    } finally {
      // Always allow the next batch to start, even if a task throws unexpectedly.
      this.isProcessing = false;
    }
  }

  getQueueLength(): number {
    return this.queue.length;
  }
}

export default new QueueService();
