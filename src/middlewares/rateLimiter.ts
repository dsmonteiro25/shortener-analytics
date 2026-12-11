import { Request, Response, NextFunction } from 'express';
import { redisConnection } from '../config/redis';

interface RateLimiterOptions {
  windowSeconds: number; // Janela de tempo em segundos (ex: 60s)
  maxRequests: number;   // Máximo de requisições permitidas na janela
  keyPrefix?: string;    // Prefixo para separar limites por rota
}

export function createRateLimiter({
  windowSeconds,
  maxRequests,
  keyPrefix = 'ratelimit',
}: RateLimiterOptions) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
      const redisKey = `${keyPrefix}:${clientIp}`;

      // Incrementa atomicamente o contador do IP no Redis
      const currentRequests = await redisConnection.incr(redisKey);

      // Na primeira requisição da janela, define o tempo de expiração (TTL)
      if (currentRequests === 1) {
        await redisConnection.expire(redisKey, windowSeconds);
      }

      const ttl = await redisConnection.ttl(redisKey);
      const remaining = Math.max(0, maxRequests - currentRequests);

      // Cabeçalhos padrão de mercado para observabilidade do cliente
      res.setHeader('X-RateLimit-Limit', maxRequests);
      res.setHeader('X-RateLimit-Remaining', remaining);

      if (currentRequests > maxRequests) {
        res.setHeader('Retry-After', ttl > 0 ? ttl : windowSeconds);
        return res.status(429).json({
          error: 'Muitas requisições. Tente novamente mais tarde.',
          retryAfterSeconds: ttl > 0 ? ttl : windowSeconds,
        });
      }

      return next();
    } catch (error) {
      // Estratégia Fail-Open: falha no Redis não indisponibiliza a rota
      console.error('⚠️ Erro no Rate Limiter (Redis):', error);
      return next();
    }
  };
}