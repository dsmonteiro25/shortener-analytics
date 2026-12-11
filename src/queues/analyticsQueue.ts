import { Queue } from 'bullmq';
import { redisConnection } from '../config/redis';

export interface ClickAnalyticsJobData {
  urlId: string;
  userAgent?: string;
  ip?: string;
}

export const analyticsQueue = new Queue<ClickAnalyticsJobData>('analytics-queue', {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 1000,
    },
    removeOnComplete: true,
  },
});