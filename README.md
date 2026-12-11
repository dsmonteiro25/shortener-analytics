# URL Shortener Analytics

API de encurtamento de URLs com **cache em Redis**, **registro de cliques assíncrono via fila (BullMQ)** e **métricas de acesso** por link. O redirecionamento é servido do cache sempre que possível, e a gravação do analytics acontece em segundo plano, sem atrasar o usuário.

## Funcionalidades

- Encurtamento de URLs com código gerado automaticamente (6 caracteres, via `nanoid`)
- Código personalizado (alias) opcional, com validação e checagem de duplicidade
- Validação de URL (apenas `http://` e `https://`)
- Redirecionamento rápido com cache no Redis (TTL de 24h) e fallback para o PostgreSQL
- Analytics assíncrono: cada clique é enfileirado no BullMQ e gravado por um worker
- Reprocessamento automático de jobs com falha (3 tentativas, backoff exponencial)
- Rate limiting por IP no endpoint de criação (10 requisições por minuto), com headers `X-RateLimit-*` e `Retry-After`
- Endpoint de healthcheck que verifica PostgreSQL e Redis

## Stack

| Camada | Tecnologia |
| --- | --- |
| Linguagem | TypeScript |
| Servidor HTTP | Express 4 |
| Banco de dados | PostgreSQL 15 + Prisma ORM 5 |
| Cache e fila | Redis 7 + ioredis |
| Filas | BullMQ |
| Infra local | Docker Compose |

## Arquitetura

```
                  POST /api/shorten
Cliente ───────────────────────────────▶ API (Express) ──▶ PostgreSQL (grava URL)
   │                                          │
   │                                          └──▶ Redis (cache url:{code}, 24h)
   │
   │  GET /:code
   └───────────────▶ API ──▶ Redis (HIT?) ──▶ PostgreSQL (se MISS)
                       │
                       ├──▶ 302 Redirect imediato
                       └──▶ BullMQ (analytics-queue)
                                  │
                                  ▼
                           Worker ──▶ PostgreSQL (click_logs)
```

O worker roda no mesmo processo da API (`src/server.ts` importa `src/workers/analyticsWorker.ts`).

## Estrutura do projeto

```
.
├── prisma/
│   ├── migrations/          # Migrações do banco
│   └── schema.prisma        # Modelos Url e ClickLog
├── src/
│   ├── config/redis.ts      # Conexão com o Redis
│   ├── lib/prisma.ts        # Cliente do Prisma
│   ├── middlewares/
│   │   └── rateLimiter.ts   # Rate limiter baseado em Redis
│   ├── queues/
│   │   └── analyticsQueue.ts
│   ├── workers/
│   │   └── analyticsWorker.ts
│   ├── app.ts               # Rotas da API
│   └── server.ts            # Ponto de entrada
├── docker-compose.yml       # PostgreSQL + Redis
├── .env.example
└── package.json
```

## Pré-requisitos

- [Node.js](https://nodejs.org/) 18 ou superior
- [Docker](https://www.docker.com/) e Docker Compose

## Como executar

1. **Clone o repositório**

   ```bash
   git clone https://github.com/dsmonteiro25/shortener-analytics.git
   cd shortener-analytics
   ```

2. **Instale as dependências**

   ```bash
   npm install
   ```

3. **Configure as variáveis de ambiente**

   ```bash
   cp .env.example .env
   ```

4. **Suba o PostgreSQL e o Redis**

   ```bash
   docker compose up -d
   ```

5. **Gere o cliente do Prisma e aplique as migrações**

   ```bash
   npm run prisma:generate
   npm run prisma:migrate
   ```

6. **Inicie o servidor em modo de desenvolvimento**

   ```bash
   npm run dev
   ```

A API estará disponível em `http://localhost:3000`.

### Build para produção

```bash
npm run build
npm start
```

## Variáveis de ambiente

| Variável | Descrição | Padrão |
| --- | --- | --- |
| `PORT` | Porta do servidor | `3000` |
| `DATABASE_URL` | String de conexão do PostgreSQL | veja `.env.example` |
| `REDIS_HOST` | Host do Redis | `localhost` |
| `REDIS_PORT` | Porta do Redis | `6379` |
| `BASE_URL` | URL base usada para montar o `shortUrl` retornado (opcional) | `http://localhost:{PORT}` |

## Endpoints

### `POST /api/shorten`

Cria um link curto. Limitado a **10 requisições por minuto por IP**.

**Body**

```json
{
  "originalUrl": "https://example.com/uma/url/bem/longa",
  "customCode": "meu-link"
}
```

`customCode` é opcional: de 3 a 20 caracteres, usando letras, números, `-` ou `_`.

**Resposta `201 Created`**

```json
{
  "code": "meu-link",
  "shortUrl": "http://localhost:3000/meu-link",
  "originalUrl": "https://example.com/uma/url/bem/longa"
}
```

**Erros**

| Status | Motivo |
| --- | --- |
| `400` | URL inválida ou `customCode` fora do padrão |
| `409` | `customCode` já está em uso |
| `429` | Limite de requisições excedido |
| `500` | Erro interno |

### `GET /:code`

Redireciona (`302`) para a URL original e registra o clique em segundo plano. Retorna `404` se o código não existir.

### `GET /api/analytics/:code`

Retorna o total de cliques e os 10 cliques mais recentes.

```json
{
  "code": "meu-link",
  "originalUrl": "https://example.com/uma/url/bem/longa",
  "totalClicks": 42,
  "recentClicks": [
    {
      "id": "…",
      "urlId": "…",
      "userAgent": "Mozilla/5.0 …",
      "ip": "::1",
      "createdAt": "2026-12-11T16:00:00.000Z"
    }
  ]
}
```

### `GET /health`

Verifica a conexão com o PostgreSQL e o Redis.

```json
{
  "status": "ok",
  "services": { "postgres": "connected", "redis": "connected" },
  "timestamp": "2026-12-11T16:00:00.000Z"
}
```

Retorna `503` se alguma dependência estiver indisponível.

## Exemplos com cURL

```bash
# Criar link curto
curl -X POST http://localhost:3000/api/shorten \
  -H "Content-Type: application/json" \
  -d '{"originalUrl": "https://github.com", "customCode": "gh"}'

# Acessar (segue o redirecionamento)
curl -L http://localhost:3000/gh

# Ver métricas
curl http://localhost:3000/api/analytics/gh

# Healthcheck
curl http://localhost:3000/health
```

## Modelo de dados

- **`urls`**: `id`, `code` (único), `originalUrl`, `createdAt`
- **`click_logs`**: `id`, `urlId` (FK para `urls`, com exclusão em cascata), `userAgent`, `ip`, `createdAt`

## Decisões de projeto

- **Cache-aside no Redis:** o redirecionamento consulta o Redis primeiro e só vai ao PostgreSQL em caso de *cache miss*, repopulando o cache em seguida.
- **Analytics fora do caminho crítico:** o clique é publicado na fila e o redirecionamento responde sem esperar a gravação no banco.
- **Rate limiter *fail-open*:** se o Redis falhar, o endpoint de criação continua disponível em vez de bloquear os usuários.

## Scripts

| Script | Descrição |
| --- | --- |
| `npm run dev` | Servidor em modo desenvolvimento com reload automático |
| `npm run build` | Compila o TypeScript para `dist/` |
| `npm start` | Executa a versão compilada |
| `npm run prisma:generate` | Gera o cliente do Prisma |
| `npm run prisma:migrate` | Executa as migrações em desenvolvimento |

## Autor

Daniel Santos Monteiro — [@dsmonteiro25](https://github.com/dsmonteiro25)
