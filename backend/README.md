# GeoPass API

## Requisitos

- Node.js 20+
- Projeto Neon PostgreSQL

## Instalação

```bash
npm install
cp .env.example .env
npm run dev
```

Preencha `DATABASE_URL` no arquivo `.env`. Nunca publique credenciais no GitHub.

## Rotas iniciais

- `GET /health`: verifica se a API está ativa.
- `POST /api/v1/location-events`: recebe evento de localização e retorna autorização da estação.

O endpoint de localização é uma base de protótipo. Antes de produção, serão adicionados autenticação forte por dispositivo, validação antifraude, precisão/idade do posicionamento, deduplicação e integração com o adaptador UWB.
