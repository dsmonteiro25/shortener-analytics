import express from 'express';
import cors from 'cors';
import { nanoid } from 'nanoid';
import { prisma } from './lib/prisma';
import { redisConnection } from './config/redis';
import { analyticsQueue } from './queues/analyticsQueue';
import { createRateLimiter } from './middlewares/rateLimiter';

export const app = express();

app.use(cors());
app.use(express.json());

const shortenRateLimiter = createRateLimiter({
  windowSeconds: 60,
  maxRequests: 10,
  keyPrefix: 'rl:shorten',
});

function isValidHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

// Rota de Healthcheck (antes de /:code para não haver conflito de rota)
app.get('/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    const redisPing = await redisConnection.ping();

    return res.status(200).json({
      status: 'ok',
      services: {
        postgres: 'connected',
        redis: redisPing === 'PONG' ? 'connected' : 'degraded',
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Erro no healthcheck:', error);
    return res.status(503).json({ status: 'error', message: 'Dependência indisponível' });
  }
});

// Rota 1: Criar URL Encurtada (com suporte opcional a customCode)
app.post('/api/shorten', shortenRateLimiter, async (req, res) => {
  try {
    const { originalUrl, customCode } = req.body;

    if (!originalUrl || !isValidHttpUrl(originalUrl)) {
      return res.status(400).json({
        error: 'URL original inválida. Informe uma URL completa com http:// ou https://',
      });
    }

    let code: string;

    if (customCode) {
      const normalizedCode = String(customCode).trim();
      const validAliasRegex = /^[a-zA-Z0-9_-]{3,20}$/;

      if (!validAliasRegex.test(normalizedCode)) {
        return res.status(400).json({
          error: 'O código personalizado deve ter entre 3 e 20 caracteres (letras, números, hífen ou underline).',
        });
      }

      const existing = await prisma.url.findUnique({ where: { code: normalizedCode } });
      if (existing) {
        return res.status(409).json({ error: 'Este código personalizado já está em uso.' });
      }

      code = normalizedCode;
    } else {
      code = nanoid(6);
    }

    const url = await prisma.url.create({
      data: {
        code,
        originalUrl,
      },
    });

    // Cache no Redis por 24 horas (86400 segundos)
    await redisConnection.set(
      `url:${code}`,
      JSON.stringify({ id: url.id, originalUrl: url.originalUrl }),
      'EX',
      86400
    );

    const baseUrl = process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;

    return res.status(201).json({
      code: url.code,
      shortUrl: `${baseUrl}/${url.code}`,
      originalUrl: url.originalUrl,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'Erro interno do servidor' });
  }
});

// Rota 2: Redirecionar com Cache + Enfileiramento de Analytics Assíncrono
app.get('/:code', async (req, res) => {
  try {
    const { code } = req.params;
    let urlId: string | null = null;
    let originalUrl: string | null = null;

    // 1. Busca no Redis (Cache HIT)
    const cachedData = await redisConnection.get(`url:${code}`);

    if (cachedData) {
      console.log(`⚡ Cache HIT no Redis [url:${code}]`);
      const parsed = JSON.parse(cachedData);
      urlId = parsed.id;
      originalUrl = parsed.originalUrl;
    } else {
      // 2. Cache MISS: Busca no PostgreSQL
      console.log(`🔍 Cache MISS! Buscando no PostgreSQL [url:${code}]`);
      const urlRecord = await prisma.url.findUnique({
        where: { code },
      });

      if (!urlRecord) {
        return res.status(404).json({ error: 'URL não encontrada' });
      }

      urlId = urlRecord.id;
      originalUrl = urlRecord.originalUrl;

      // Popula o Redis para as próximas chamadas
      await redisConnection.set(
        `url:${code}`,
        JSON.stringify({ id: urlRecord.id, originalUrl: urlRecord.originalUrl }),
        'EX',
        86400
      );
    }

    // 3. Publica o evento de clique na fila (Não bloqueia o redirect!)
    if (urlId) {
      await analyticsQueue.add('log-click', {
        urlId,
        userAgent: req.headers['user-agent'],
        ip: req.ip || req.socket.remoteAddress,
      });
    }

    // 4. Redirecionamento instantâneo
    return res.redirect(302, originalUrl!);
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'Erro ao processar redirecionamento' });
  }
});

// Rota 3: Visualizar Analytics de um Link Curto
app.get('/api/analytics/:code', async (req, res) => {
  try {
    const { code } = req.params;

    const urlRecord = await prisma.url.findUnique({
      where: { code },
      include: {
        _count: {
          select: { clicks: true },
        },
        clicks: {
          take: 10,
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!urlRecord) {
      return res.status(404).json({ error: 'URL não encontrada' });
    }

    return res.json({
      code: urlRecord.code,
      originalUrl: urlRecord.originalUrl,
      totalClicks: urlRecord._count.clicks,
      recentClicks: urlRecord.clicks,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'Erro ao buscar métricas' });
  }
});