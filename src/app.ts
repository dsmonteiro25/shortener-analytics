import express from 'express';
import cors from 'cors';
import { nanoid } from 'nanoid';
import { prisma } from './lib/prisma';
import { redisConnection } from './config/redis';
import { analyticsQueue } from './queues/analyticsQueue';

export const app = express();

app.use(cors());
app.use(express.json());

// Rota 1: Criar URL Encurtada
app.post('/api/shorten', async (req, res) => {
  try {
    const { originalUrl } = req.body;

    if (!originalUrl) {
      return res.status(400).json({ error: 'URL original é obrigatória' });
    }

    const code = nanoid(6);

    const url = await prisma.url.create({
      data: {
        code,
        originalUrl,
      },
    });

    // Cache no Redis por 24 horas (86400 segundos)
    await redisConnection.set(`url:${code}`, JSON.stringify({ id: url.id, originalUrl: url.originalUrl }), 'EX', 86400);

    return res.status(201).json({
      code: url.code,
      shortUrl: `http://localhost:${process.env.PORT || 3000}/${url.code}`,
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
      console.log(`🐢 Cache MISS! Buscando no PostgreSQL [url:${code}]`);
      const urlRecord = await prisma.url.findUnique({
        where: { code },
      });

      if (!urlRecord) {
        return res.status(404).json({ error: 'URL não encontrada' });
      }

      urlId = urlRecord.id;
      originalUrl = urlRecord.originalUrl;

      // Popula o Redis para as próximas chamadas
      await redisConnection.set(`url:${code}`, JSON.stringify({ id: urlRecord.id, originalUrl: urlRecord.originalUrl }), 'EX', 86400);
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