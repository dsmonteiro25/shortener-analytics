import { Worker, Job } from 'bullmq';
import { redisConnection } from '../config/redis';
import { prisma } from '../lib/prisma';
import { ClickAnalyticsJobData } from '../queues/analyticsQueue';

export const analyticsWorker = new Worker<ClickAnalyticsJobData>(
  'analytics-queue',
  async (job: Job<ClickAnalyticsJobData>) => {
    const { urlId, userAgent, ip } = job.data;

    // Gravação assíncrona no banco de dados sem afetar o usuário final
    await prisma.clickLog.create({
      data: {
        urlId: String(urlId),
        userAgent: userAgent || 'Desconhecido',
        ip: ip || '127.0.0.1',
      },
    });

    console.log(`📊 Analytics gravado com sucesso no PostgreSQL para a URL ID: ${urlId}`);
  },
  {
    connection: redisConnection,
  }
);

analyticsWorker.on('failed', (job, err) => {
  console.error(`❌ Falha ao processar job ${job?.id} de analytics:`, err);
});